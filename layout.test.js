import { test } from "node:test";
import assert from "node:assert/strict";
import { LAYOUT_ZONES, LAYOUT_SECTIONS, validLayout, normalizeLayout, validPanelPreferences } from "./layout.js";

test("remembered panels accept known paper/live/automatic IDs but reject invalid state", () => {
  assert.equal(validPanelPreferences({ "scenario-title": false, "live-scenario-title": true, "automatic-title": false, "automatic-harvest-title": true }), true);
  assert.equal(validPanelPreferences({ "scenario-title": "false" }), false);
  assert.equal(validPanelPreferences({ unknown: true }), false);
  assert.equal(validPanelPreferences(null), false);
  assert.equal(validPanelPreferences({ "sell-modes-title": false, "ai-bots-title": true, "researched-profile-panel": false,
    "researched-sizing-panel": true, "researched-sectors-panel": false, "ai-sell-review-title": false }), true);
});

function layout() {
  return Object.fromEntries(LAYOUT_ZONES.map(zone => [zone, zone === "overview-main" ? [...LAYOUT_SECTIONS] : []]));
}

test("layout allows sections to move between columns without losing empty drop zones", () => {
  const value = layout();
  value["market-right"].push(value["overview-main"].shift());
  value["main-stack"].push(value["overview-main"].pop());
  assert.equal(validLayout(value), true);
});

test("older saved layouts move account statistics to the new top row without moving other sections", () => {
  const legacy = layout();
  legacy["overview-main"] = ["holdings-title", "account-overview"];
  legacy["overview-side"] = ["autosell-title"];
  legacy["main-stack"] = LAYOUT_SECTIONS.filter(id => !["holdings-title", "account-overview", "autosell-title"].includes(id));
  delete legacy["overview-top"];
  const migrated = normalizeLayout(legacy);
  assert.equal(validLayout(migrated), true);
  assert.deepEqual(migrated["overview-top"], ["account-overview"]);
  assert.deepEqual(migrated["overview-main"], ["holdings-title"]);
  assert.deepEqual(migrated["overview-side"], ["autosell-title"]);
  assert.deepEqual(migrated["main-stack"], legacy["main-stack"]);
  assert.deepEqual(legacy["overview-main"], ["holdings-title", "account-overview"]);
  const duplicate = { ...legacy, "overview-side": [...legacy["overview-side"], "account-overview"] };
  assert.equal(normalizeLayout(duplicate), null);
});

test("layout rejects unknown, duplicate or missing sections and invalid zones", () => {
  const duplicate = layout();
  duplicate["overview-main"][1] = duplicate["overview-main"][0];
  const unknown = layout();
  unknown["overview-main"][0] = "unknown";
  const missing = layout();
  missing["overview-main"].pop();
  const badZone = layout();
  badZone["main-stack"] = "not an array";
  const missingZone = layout();
  delete missingZone["market-left"];
  for (const value of [null, [], {}, duplicate, unknown, missing, badZone, missingZone,
    { ...layout(), surprise: [] }]) {
    assert.equal(validLayout(value), false);
  }
});
