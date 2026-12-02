// Pure Vision Tints is moving. Appointments through Dec 31, 2026 are in Hockley; the Houston
// location opens Jan 4, 2027. Jan 1-3 is closed (moving). Keep in sync with app/locations.ts
// in the purevision-book repo.
export const LOCATIONS = {
  hockley: {
    id: "hockley",
    name: "Hockley",
    address: "33619 Falcon Spring Street, Hockley, TX 77447",
    until: "2026-12-31",
    slots: [
      { label: "9AM", hour: 9 }, { label: "11AM", hour: 11 }, { label: "1PM", hour: 13 },
      { label: "3PM", hour: 15 }, { label: "5PM", hour: 17 },
    ],
  },
  houston: {
    id: "houston",
    name: "Houston",
    address: "4108 Dawn Street, Houston, TX 77025",
    from: "2027-01-04",
    slots: [
      { label: "10AM", hour: 10 }, { label: "12PM", hour: 12 }, { label: "2PM", hour: 14 },
      { label: "4PM", hour: 16 }, { label: "6PM", hour: 18 },
    ],
  },
};

// dateStr = "YYYY-MM-DD" (Central calendar date). Returns null on closed days.
export function locationForDate(dateStr) {
  const d = String(dateStr || "").slice(0, 10);
  if (d <= LOCATIONS.hockley.until) return LOCATIONS.hockley;
  if (d >= LOCATIONS.houston.from) return LOCATIONS.houston;
  return null;
}
