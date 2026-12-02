import ExcelJS from "exceljs";
import nodemailer from "nodemailer";
import { pathToFileURL } from "node:url";
import Holidays from "date-holidays";

const ZONE = "Europe/Madrid";
const DATABASE_URL = "https://partes-trabajo-erdella-default-rtdb.europe-west1.firebasedatabase.app";

async function databaseRequest(path, method = "GET", body) {
  const secret = process.env.FIREBASE_DATABASE_SECRET;
  const response = await fetch(`${DATABASE_URL}/${path}.json?auth=${encodeURIComponent(secret)}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`Firebase respondió ${response.status} en ${path}.`);
  return response.json();
}

function localIsoDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(date);
  const values = Object.fromEntries(parts.filter(part => part.type !== "literal").map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}
function addDays(iso, days) {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
export function previousCompleteWeek(todayIso) {
  const date = new Date(`${todayIso}T12:00:00Z`);
  const daysSinceMonday = (date.getUTCDay() + 6) % 7;
  const currentMonday = addDays(todayIso, -daysSinceMonday);
  return { start: addDays(currentMonday, -7), end: addDays(currentMonday, -1) };
}
export function monthlyWindow(todayIso, extra = "") {
  const [year, month] = todayIso.split("-").map(Number);
  const holidays = new Holidays("ES", "PV");
  const excluded = new Set(extra.split(",").map(date => date.trim()));
  const valid = [];
  for (let day = 1; day <= 12 && valid.length < 2; day++) {
    const iso = `${todayIso.slice(0, 7)}-${String(day).padStart(2, "0")}`;
    const date = new Date(`${iso}T12:00:00Z`);
    if (date.getUTCDay() !== 0 && !holidays.isHoliday(date) && !excluded.has(iso)) valid.push(iso);
  }
  if (valid.length < 2) throw new Error("No se pudo calcular el segundo día laborable.");
  const end = new Date(Date.UTC(year, month - 1, 0)).toISOString().slice(0, 10);
  return { due: valid[1], start: `${end.slice(0, 7)}-01`, end };
}
const durationFormat = '[<0.416666666666666]"00"[h]:mm;[<4.16666666666666]"0"[h]:mm;[h]:mm';

function excelDuration(start, end) {
  if (!start || !end) return "";
  const [sh, sm] = start.split(":").map(Number);
  const [eh, em] = end.split(":").map(Number);
  let minutes = (eh * 60 + em) - (sh * 60 + sm);
  if (minutes < 0) minutes += 1440;
  return minutes / 1440;
}
function distance(service) {
  return Number(service.endKm || 0) - Number(service.startKm || 0);
}
export async function workbookBuffer(records, monthly = false) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Partes de trabajo Erdella";
  const sheet = workbook.addWorksheet(monthly ? "Partes mensuales" : "Partes semanales", { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = [
    ["FECHA", "date", 13], ["TRABAJADOR", "worker", 34], ["LÍNEA", "line", 10],
    ["MATRÍCULA", "vehicle", 18], ["TIPO DE CAMIÓN", "vehicleType", 22], ["RUTA", "route", 34],
    ["HORA INICIO", "startTime", 14], ["HORA FIN", "endTime", 14], ["DURACIÓN", "duration", 16],
    ["KM INICIALES", "startKm", 16], ["KM FINALES", "endKm", 16], ["KM REALIZADOS", "distance", 16],
    ["OBSERVACIONES", "notes", 34]
  ].map(([header, key, width]) => ({ header, key, width }));
  sheet.getColumn("duration").numFmt = durationFormat;
  sheet.getRow(1).font = { bold: true, color: { argb: "FF111827" } };
  sheet.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFF200" } };
  sheet.getRow(1).alignment = { horizontal: "center", vertical: "middle", wrapText: true };
  sheet.autoFilter = "A1:M1";

  for (const record of records) {
    const services = record.vehicle === "Varios" && Array.isArray(record.services) && record.services.length ? record.services : [record];
    const totalKm = services.reduce((sum, service) => sum + distance(service), 0);
    sheet.addRow({
      date: record.date, worker: record.worker, line: "RESUMEN", vehicle: "", vehicleType: "", route: record.route,
      startTime: record.startTime, endTime: record.endTime, duration: excelDuration(record.startTime, record.endTime),
      startKm: "", endKm: "", distance: totalKm, notes: record.notes || ""
    });
    services.forEach((service, index) => sheet.addRow({
      date: record.date, worker: record.worker, line: index + 1, vehicle: service.vehicle || "", vehicleType: service.vehicleType || "",
      route: service.route || "", startTime: service.startTime, endTime: service.endTime,
      duration: excelDuration(service.startTime, service.endTime), startKm: service.startKm, endKm: service.endKm,
      distance: distance(service), notes: ""
    }));
  }
  return workbook.xlsx.writeBuffer();
}

async function main() {
  const monthly = process.env.REPORT_PERIOD === "monthly";
  const test = monthly && process.env.TEST_MAIL === "true";
  const today = localIsoDate();
  const period = monthly ? monthlyWindow(today, process.env.ADDITIONAL_HOLIDAYS) : previousCompleteWeek(today);
  if (monthly && !test && today !== period.due) {
    console.log(`Hoy no es el día de envío mensual (${period.due}).`);
    return;
  }
  const required = ["SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD", "MAIL_FROM", "MAIL_TO"];
  if (!test) required.push("FIREBASE_DATABASE_SECRET");
  for (const name of required) if (!process.env[name]) throw new Error(`Falta el secreto ${name}.`);
  const forced = process.env.FORCE_SEND === "true";
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 465),
    secure: Number(process.env.SMTP_PORT || 465) === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD }
  });
  await transport.verify();
  if (test) {
    const info = await transport.sendMail({
      from: process.env.MAIL_FROM, to: process.env.MAIL_TO,
      subject: "PRUEBA · Informe mensual de Soraya",
      text: "Prueba de entrega. El Excel adjunto está vacío y no contiene datos reales.",
      attachments: [{ filename: "PRUEBA_soraya.xlsx", content: await workbookBuffer([], true) }]
    });
    if (!info.accepted?.length) throw new Error("El servidor de correo no aceptó el mensaje de prueba.");
    console.log("El servidor de correo aceptó el mensaje de prueba.");
    return;
  }
  const devices = await databaseRequest("sorayaDevices") || {};
  let sent = 0;
  for (const [uid, device] of Object.entries(devices)) {
    const markerPath = monthly ? `monthlyExportsSoraya/${period.start.slice(0, 7)}/${uid}` : `weeklyExports/${period.start}/${uid}`;
    if (!forced && await databaseRequest(markerPath)) continue;
    const records = Object.values(device.records || {})
      .filter(record => record.date >= period.start && record.date <= period.end)
      .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.startTime).localeCompare(String(b.startTime)));
    if (!records.length) continue;
    const workers = [...new Set(records.map(record => record.worker).filter(Boolean))];
    const deviceName = workers.join(", ") || device.metadata?.name || uid.slice(0, 8);
    const fileLabel = deviceName.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 55);
    const content = await workbookBuffer(records, monthly);
    const info = await transport.sendMail({
      from: process.env.MAIL_FROM, to: process.env.MAIL_TO,
      subject: `Partes ${monthly ? "mensuales" : "semanales"} · ${deviceName} · ${period.start} a ${period.end}`,
      text: `Se adjunta el Excel enviado por el dispositivo de ${deviceName}, con sus partes entre ${period.start} y ${period.end}.\n\nPartes incluidos: ${records.length}.`,
      attachments: [{ filename: `partes_${fileLabel}_${period.start}_${period.end}.xlsx`, content }]
    });
    await databaseRequest(markerPath, "PUT", { sentAt: Date.now(), end: period.end, records: records.length, messageId: info.messageId || "" });
    sent++;
  }
  console.log(`Informes enviados: ${sent}. Periodo: ${period.start} a ${period.end}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
