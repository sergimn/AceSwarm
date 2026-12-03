import { expect, test } from "vitest";
import { EngineConnections } from "../src/engine-connections.ts";

/** An engine API that answers what `answers` says for each base URL, when `release` is called for it. */
function engineApi(answers: Record<string, boolean | Error>): {
  ace: { connected: (baseUrl: string) => Promise<boolean> };
  asked: string[];
  pending: Map<string, () => void>;
} {
  const asked: string[] = [];
  const pending = new Map<string, () => void>();
  const ace = {
    connected: async (baseUrl: string): Promise<boolean> => {
      asked.push(baseUrl);
      await new Promise<void>((resolve) => pending.set(baseUrl, resolve));
      pending.delete(baseUrl);
      const answer = answers[baseUrl];
      if (answer === undefined || answer instanceof Error) {
        throw answer ?? new Error("no answer");
      }
      return answer;
    },
  };
  return { ace, asked, pending };
}

/** Lets every pending answer through, and waits until the sample that asked for them is done. */
async function answerAll(api: { pending: Map<string, () => void> }, sample: Promise<void>): Promise<void> {
  await Promise.resolve();
  for (const release of api.pending.values()) {
    release();
  }
  await sample;
}

test("asks each engine on its own address and keeps what each said", async () => {
  const api = engineApi({ "http://172.31.250.130:6878": true, "http://172.31.250.131:6878": false });
  const connections = new EngineConnections(api.ace, 6878);
  await answerAll(
    api,
    connections.sample([
      { engine: "e1", ip: "172.31.250.130" },
      { engine: "e2", ip: "172.31.250.131" },
      // An engine without an address on the engines network can't be asked.
      { engine: "e3", ip: "" },
    ]),
  );
  expect(api.asked.toSorted((one, other) => one.localeCompare(other))).toEqual([
    "http://172.31.250.130:6878",
    "http://172.31.250.131:6878",
  ]);
  expect(connections.of("e1")).toBe(true);
  expect(connections.of("e2")).toBe(false);
  expect(connections.of("e3")).toBeUndefined();
});

test("an engine that gives no answer has none, and one that went is forgotten", async () => {
  const answers: Record<string, boolean | Error> = { "http://10.0.0.1:6878": true, "http://10.0.0.2:6878": true };
  const api = engineApi(answers);
  const connections = new EngineConnections(api.ace, 6878);
  const both = [
    { engine: "e1", ip: "10.0.0.1" },
    { engine: "e2", ip: "10.0.0.2" },
  ];
  await answerAll(api, connections.sample(both));
  expect([connections.of("e1"), connections.of("e2")]).toEqual([true, true]);

  // e1 no longer answers: what it said before is not what it would say now.
  answers["http://10.0.0.1:6878"] = new Error("timed out");
  await answerAll(api, connections.sample(both));
  expect([connections.of("e1"), connections.of("e2")]).toEqual([undefined, true]);

  // e2 went: a later engine with its name starts with nothing.
  await answerAll(api, connections.sample([{ engine: "e1", ip: "10.0.0.1" }]));
  expect(connections.of("e2")).toBeUndefined();
});

test("an engine that is still answering is not asked again, and keeps what it said meanwhile", async () => {
  const api = engineApi({ "http://10.0.0.1:6878": false });
  const connections = new EngineConnections(api.ace, 6878);
  const engines = [{ engine: "e1", ip: "10.0.0.1" }];
  await answerAll(api, connections.sample(engines));
  expect(connections.of("e1")).toBe(false);

  // A slow answer: the next sample comes before it.
  const slow = connections.sample(engines);
  await Promise.resolve();
  await connections.sample(engines);
  expect(api.asked).toHaveLength(2);
  expect(connections.of("e1")).toBe(false);
  await answerAll(api, slow);
  expect(connections.of("e1")).toBe(false);

  // Once it answered, it is asked again.
  await answerAll(api, connections.sample(engines));
  expect(api.asked).toHaveLength(3);
});
