import { test } from "node:test";
import assert from "node:assert/strict";
import { unwrapJsonString, toolLabel } from "../web/mcp.js";

test("unwraps a JSON string literal into real lines", () => {
  assert.equal(unwrapJsonString('"Top stories\\n\\n1. A \\"quoted\\" headline"'), 'Top stories\n\n1. A "quoted" headline');
});

test("leaves plain text alone", () => {
  assert.equal(unwrapJsonString("50.00 EUR = 53.52 USD"), "50.00 EUR = 53.52 USD");
  assert.equal(unwrapJsonString('He said "hi" and "bye"'), 'He said "hi" and "bye"');
});

test("leaves non-string JSON and malformed quotes alone", () => {
  assert.equal(unwrapJsonString('"not \\x valid"'), '"not \\x valid"');
  assert.equal(unwrapJsonString('"'), '"');
  assert.equal(unwrapJsonString(""), "");
  assert.equal(unwrapJsonString(undefined), undefined);
});

test("unwraps Home Assistant's {\"result\": \"…\"} wrapper", () => {
  assert.equal(unwrapJsonString('{"result": "Live Context:\\n- names: Angel\\n  state: \'off\'"}'),
    "Live Context:\n- names: Angel\n  state: 'off'");
  assert.equal(unwrapJsonString('{"result": "x", "other": 1}'), '{"result": "x", "other": 1}');
  assert.equal(unwrapJsonString('{"result": {"a": 1}}'), '{"result": {"a": 1}}');
});

test("tool labels for the status line", () => {
  assert.equal(toolLabel("web_search"), "web search");
  assert.equal(toolLabel("media_player__HassSetVolume"), "set volume");
  assert.equal(toolLabel("homeassistant__GetLiveContext"), "get live context");
  assert.equal(toolLabel("todo__get_items"), "get items");
  assert.equal(toolLabel("intent__HassTurnOn"), "turn on");
});
