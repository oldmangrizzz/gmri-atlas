// Clock awareness: everything is judged in local DFW time (America/Chicago),
// by day of week and time of day, the way system status management plans.

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
export const GEV_TIME_ZONE = 'America/Chicago';

/** Local day ('mon'...) and minutes since midnight for an instant, in DFW time. */
export function localClock(at = new Date(), timeZone = GEV_TIME_ZONE) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const day = parts.weekday.slice(0, 3).toLowerCase();
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  return { day, minutes, hhmm: `${parts.hour}:${parts.minute}` };
}

/** Valhalla's date_time.value: local 'YYYY-MM-DDTHH:mm' in DFW time. */
export function valhallaLocalDateTime(
  at = new Date(),
  timeZone = GEV_TIME_ZONE,
) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

function parseHHMM(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text).trim());
  if (!m) throw new Error(`bad time "${text}" (want HH:MM)`);
  const v = Number(m[1]) * 60 + Number(m[2]);
  if (v > 24 * 60) throw new Error(`bad time "${text}"`);
  return v;
}

/** Does a {days, hours:['HH:MM-HH:MM', ...]} window cover this local clock? Overnight windows wrap. */
export function windowCovers(when, clock) {
  if (!when) return true;
  const days = when.days || DAYS;
  const hours = when.hours || ['00:00-24:00'];
  for (const span of hours) {
    const [a, b] = span.split('-').map(parseHHMM);
    if (a <= b) {
      if (days.includes(clock.day) && clock.minutes >= a && clock.minutes < b)
        return true;
    } else {
      // Overnight, e.g. 22:00-06:00: evening part belongs to the listed day,
      // the early-morning part to the day after.
      const prev = DAYS[(DAYS.indexOf(clock.day) + 6) % 7];
      if (days.includes(clock.day) && clock.minutes >= a) return true;
      if (days.includes(prev) && clock.minutes < b) return true;
    }
  }
  return false;
}

export function validateWindow(when) {
  if (!when) return;
  for (const d of when.days || [])
    if (!DAYS.includes(d)) throw new Error(`bad day "${d}"`);
  for (const span of when.hours || []) {
    const parts = String(span).split('-');
    if (parts.length !== 2) throw new Error(`bad hours "${span}"`);
    parts.forEach(parseHHMM);
  }
}
