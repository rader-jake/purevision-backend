// Pure Vision Tints operates from one location: 4108 Dawn Street, Houston (moved from Hockley in
// December 2026). Keep in sync with app/locations.ts in the purevision-book repo.
export const LOCATIONS = {
  houston: {
    id: "houston",
    name: "Houston",
    address: "4108 Dawn Street, Houston, TX 77025",
    slots: [
      { label: "10AM", hour: 10 }, { label: "12PM", hour: 12 }, { label: "2PM", hour: 14 },
      { label: "4PM", hour: 16 }, { label: "6PM", hour: 18 },
    ],
  },
};

// Kept as a function so callers don't change; every date maps to the Houston shop.
export function locationForDate(_dateStr) {
  return LOCATIONS.houston;
}
