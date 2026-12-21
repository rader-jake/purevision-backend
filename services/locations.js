// Pure Vision Tints operates from one location: 4108 Dawn Street, Houston (moved from Hockley in
// December 2026). The numbers live in config/scheduling.js; this stays as the older, simpler lookup.
import { schedulingFor } from "../config/scheduling.js";

const cfg = schedulingFor("pure-vision-tints");

export const LOCATIONS = {
  houston: { id: "houston", name: "Houston", address: cfg.address, slots: cfg.slots },
};

// Kept as a function so callers don't change; every date maps to the Houston shop.
export function locationForDate(_dateStr) {
  return LOCATIONS.houston;
}
