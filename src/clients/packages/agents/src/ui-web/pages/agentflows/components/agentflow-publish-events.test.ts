import assert from "node:assert/strict";
import test from "node:test";

import {
  createPublishEventsConfig,
  getPublishEventsFieldMode,
  isPublishEventsStringArray,
  setPublishEventsFieldMode,
  setPublishEventsFixedValue,
  tryParsePublishEventsJson,
} from "./agentflow-publish-events";

test("Publish Events starts with a fixed type and omitted optional fields", () => {
  const config = createPublishEventsConfig();

  assert.deepEqual(JSON.parse(JSON.stringify(config)), {
    fixedFields: { type: "" },
    generatedFields: [],
  });
  assert.equal(getPublishEventsFieldMode(config, "type"), "fixed");
  assert.equal(getPublishEventsFieldMode(config, "subject"), "omitted");
  assert.deepEqual(setPublishEventsFieldMode(config, "type", "omitted"), config);
});

test("null optional strings and tags are omitted while a present null data value is fixed", () => {
  const config = {
    fixedFields: { type: "orders.created", scope: null, tags: null, data: null },
    generatedFields: [],
  };

  assert.equal(getPublishEventsFieldMode(config, "scope"), "omitted");
  assert.equal(getPublishEventsFieldMode(config, "tags"), "omitted");
  assert.equal(getPublishEventsFieldMode(config, "data"), "fixed");
});

test("changing field modes keeps a single shared template value", () => {
  const config = createPublishEventsConfig();
  const fixed = setPublishEventsFixedValue(config, "subject", "Order created");
  const generated = setPublishEventsFieldMode(
    { ...fixed, modelProviderId: "provider-1", instructions: "Generate an event." },
    "subject",
    "generated",
  );

  assert.equal(Object.hasOwn(generated.fixedFields, "subject"), false);
  assert.deepEqual(generated.generatedFields, ["subject"]);

  const omitted = setPublishEventsFieldMode(generated, "subject", "omitted");
  assert.deepEqual(omitted.generatedFields, []);
  assert.equal(Object.hasOwn(omitted.fixedFields, "subject"), false);
  assert.equal(omitted.modelProviderId, null);
  assert.equal(omitted.instructions, null);
});

test("fixed JSON accepts arrays, numbers and other JSON values", () => {
  assert.deepEqual(tryParsePublishEventsJson('["a", 2]'), ["a", 2]);
  assert.equal(tryParsePublishEventsJson("42"), 42);
  assert.equal(tryParsePublishEventsJson("null"), null);
  assert.equal(tryParsePublishEventsJson("{"), undefined);
});

test("fixed tags require a JSON array of strings", () => {
  assert.equal(isPublishEventsStringArray(tryParsePublishEventsJson('["urgent", "order"]')), true);
  assert.equal(isPublishEventsStringArray(tryParsePublishEventsJson("[1, 2]")), false);
  assert.equal(isPublishEventsStringArray(tryParsePublishEventsJson("{}")), false);
});
