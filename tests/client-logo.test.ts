import { test } from "node:test";
import assert from "node:assert/strict";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { BOT_BADGE_SVG, BOT_SIDEBAR_SVG, IM_LOGO_SVG } from "../client/logo.ts";

// Paseo validates inline PluginSvgIcon markup when the client contribution
// registers; an invalid document silently renders nothing.
test("侧栏单色标与命令中心硬件徽标均为宿主可接受的自包含 SVG", () => {
  assert.equal(findSvgIconProblem(BOT_SIDEBAR_SVG), null);
  assert.match(BOT_SIDEBAR_SVG, /\bviewBox="0 0 24 24"/);
  assert.match(BOT_SIDEBAR_SVG, /currentColor/);

  assert.equal(findSvgIconProblem(BOT_BADGE_SVG), null);
  assert.match(BOT_BADGE_SVG, /\bviewBox="0 0 512 512"/);
  assert.equal(IM_LOGO_SVG, BOT_BADGE_SVG);
});
