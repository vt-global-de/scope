import assert from "node:assert/strict";
import test from "node:test";
import { checkUrl, classifyHttpStatus, createStatusChecker, parseHttpUrl } from "../src/status.mjs";

test("accepts only HTTP URLs", () => {
  assert.equal(parseHttpUrl("https://example.com").hostname, "example.com");
  assert.equal(parseHttpUrl("javascript:alert(1)"), null);
  assert.equal(parseHttpUrl(""), null);
});

test("reuses health results until the target identity changes", async () => {
  const service = { id: "website", name: "Website", url: "https://example.test" };
  const config = { groups: [{ id: "public", items: [service] }] };
  let requests = 0;
  const getStatuses = createStatusChecker(async () => config, {
    fetchImpl: async () => { requests++; return { status: 200 }; }
  });
  const first = await getStatuses();
  assert.equal(first[0].status, "up");
  assert.strictEqual(await getStatuses(), first);
  assert.equal(requests, 1);
  service.id = "new-website";
  assert.equal((await getStatuses())[0].id, "public:new-website");
  assert.equal(requests, 2);
});

test("classifies HTTP responses", () => {
  assert.equal(classifyHttpStatus(200), "up");
  assert.equal(classifyHttpStatus(302), "up");
  assert.equal(classifyHttpStatus(401), "up");
  assert.equal(classifyHttpStatus(404), "down");
  assert.equal(classifyHttpStatus(503), "down");
});

test("marks invalid configuration without making a request", async () => {
  const result = await checkUrl("wrong", { fetchImpl: () => assert.fail("fetch must not run") });
  assert.equal(result.status, "down");
});

for (const headStatus of [400, 405, 501, 502]) {
  test(`retries HEAD ${headStatus} with GET`, async () => {
    const methods = [];
    const result = await checkUrl("https://example.com", {
      fetchImpl: async (_url, options) => {
        methods.push(options.method);
        return { status: options.method === "HEAD" ? headStatus : 200 };
      }
    });

    assert.deepEqual(methods, ["HEAD", "GET"]);
    assert.equal(result.status, "up");
    assert.equal(result.httpStatus, 200);
  });
}

test("keeps an actual server error down after GET verification", async () => {
  const methods = [];
  const result = await checkUrl("https://example.com", {
    fetchImpl: async (_url, options) => {
      methods.push(options.method);
      return { status: 503 };
    }
  });

  assert.deepEqual(methods, ["HEAD", "GET"]);
  assert.equal(result.status, "down");
  assert.equal(result.httpStatus, 503);
});

test("supports explicit methods, status codes and redirects", async () => {
  let options;
  const result = await checkUrl("https://example.com", {
    method: "GET",
    expectedStatuses: [204],
    followRedirects: true,
    fetchImpl: async (_url, requestOptions) => {
      options = requestOptions;
      return { status: 204 };
    }
  });
  assert.equal(result.status, "up");
  assert.equal(options.method, "GET");
  assert.equal(options.redirect, "follow");
  assert.equal(typeof result.responseTimeMs, "number");
});
