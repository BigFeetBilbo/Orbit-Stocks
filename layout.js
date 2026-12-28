export const LAYOUT_ZONES = ["overview-top", "overview-main", "overview-side", "main-stack", "market-left", "market-center", "market-right"];
export const LAYOUT_SECTIONS = [
  "holdings-title", "account-overview", "autosell-title", "command-title", "holdings-area-title",
  "scan-title", "alerts-title", "trade-title", "random-buy-title", "ideas-title",
];
export const COLLAPSIBLE_PANELS = [
  "holdings-title", "holdings-area-title", "scenario-title", "live-scenario-title", "automatic-title", "automatic-harvest-title",
  "command-title", "scan-title", "alerts-title", "trade-title", "random-buy-title", "ideas-title", "autosell-title", "profit-journal-title",
  "daily-autosell-title", "researched-buy-title", "ai-sell-review-title",
  "sell-modes-title", "ai-bots-title", "researched-profile-panel", "researched-sizing-panel", "researched-sectors-panel",
];
export function validPanelPreferences(panels) {
  return panels !== null && typeof panels === "object" && !Array.isArray(panels) &&
    Object.entries(panels).every(([id, open]) => COLLAPSIBLE_PANELS.includes(id) && typeof open === "boolean");
}

export function validLayout(layout) {
  if (!layout || typeof layout !== "object" || Array.isArray(layout) ||
      Object.keys(layout).length !== LAYOUT_ZONES.length ||
      !LAYOUT_ZONES.every(zone => Object.hasOwn(layout, zone) && Array.isArray(layout[zone]))) return false;
  const sections = LAYOUT_ZONES.flatMap(zone => layout[zone]);
  return sections.length === LAYOUT_SECTIONS.length && new Set(sections).size === sections.length &&
    sections.every(section => LAYOUT_SECTIONS.includes(section));
}

export function normalizeLayout(layout) {
  if (validLayout(layout)) return layout;
  const oldZones = LAYOUT_ZONES.filter(zone => zone !== "overview-top");
  if (!layout || typeof layout !== "object" || Array.isArray(layout) ||
      Object.keys(layout).length !== oldZones.length ||
      !oldZones.every(zone => Object.hasOwn(layout, zone) && Array.isArray(layout[zone]))) return null;
  const migrated = Object.fromEntries(oldZones.map(zone =>
    [zone, layout[zone].filter(section => section !== "account-overview")]));
  migrated["overview-top"] = ["account-overview"];
  const originals = oldZones.flatMap(zone => layout[zone]);
  return originals.filter(section => section === "account-overview").length === 1 && validLayout(migrated)
    ? migrated : null;
}
