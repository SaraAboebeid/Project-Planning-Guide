/* Where the sun is (2026-12-03), for the 3D view's sun and shadows and the daylight
   plans. NOAA's solar position equations (accurate to well under a degree), in
   Swedish standard time (UTC+1, no summer time) like the weather file. */

export interface SunMoment { month: number; day: number; hour: number }
export interface SunPos { altitudeDeg: number; azimuthDeg: number }   // azimuth clockwise from north

export const DEFAULT_MOMENT: SunMoment = { month: 3, day: 21, hour: 12 };
const DAYS_BEFORE = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
export const dayOfYear = (m: SunMoment) => DAYS_BEFORE[m.month - 1]! + m.day;   // 1-365
export const daysIn = (month: number) => [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;

/** Sun position at `hours` (decimal clock hours, standard time UTC+1) on a day of the year. */
export function sunAt(lat: number, lon: number, doy: number, hours: number): SunPos {
  const rad = Math.PI / 180;
  const g = ((2 * Math.PI) / 365) * (doy - 1 + (hours - 1 - 12) / 24);   // fractional year (UTC hour = hours - 1)
  const eqt = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
  const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g)
    + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
  const tst = hours * 60 + eqt + 4 * lon - 60;                            // true solar time, minutes
  const ha = (tst / 4 - 180) * rad;
  const phi = lat * rad;
  const cosZ = Math.sin(phi) * Math.sin(decl) + Math.cos(phi) * Math.cos(decl) * Math.cos(ha);
  const zen = Math.acos(Math.max(-1, Math.min(1, cosZ)));
  const az = Math.atan2(Math.sin(ha), Math.cos(ha) * Math.sin(phi) - Math.tan(decl) * Math.cos(phi)) / rad + 180;
  return { altitudeDeg: 90 - zen / rad, azimuthDeg: ((az % 360) + 360) % 360 };
}

/** The sun at the moment's time: hour is decimal clock time (12.25 = 12:15). A whole hour
 *  stands for the weather file's hour hour..hour+1, so it is taken at its middle. */
export const sunOfMoment = (lat: number, lon: number, m: SunMoment) =>
  sunAt(lat, lon, dayOfYear(m), Number.isInteger(m.hour) ? m.hour + 0.5 : m.hour);
export const clock = (h: number) => `${String(Math.floor(h)).padStart(2, "0")}:${String(Math.round((h % 1) * 60)).padStart(2, "0")}`;

/** The sun's path over a day, every 15 minutes while it is up. */
export function sunPath(lat: number, lon: number, m: SunMoment): SunPos[] {
  const out: SunPos[] = [];
  for (let h = 0; h <= 24; h += 0.25) { const s = sunAt(lat, lon, dayOfYear(m), h); if (s.altitudeDeg > 0) out.push(s); }
  return out;
}

const COMPASS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
export const compassWord = (az: number) => COMPASS[Math.round((((az % 360) + 360) % 360) / 45) % 8]!;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const monthName = (m: number) => MONTHS[m - 1]!;
