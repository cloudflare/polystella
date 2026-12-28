// Web APIs only: tests/read-json.test.ts runs this on Node, and tests/workerd/read-json.test.ts in workerd.
import { describe, expect, it } from "vitest";

import { BodyTooLargeError, readJson } from "../../src/server/http.js";
import { HttpError } from "../../src/server/parse.js";

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const JSON_TYPE = { "content-type": "application/json" };

/** A POST whose body arrives in the given chunks; no chunks is an empty stream, and `null` is no body at all. */
const post = (chunks: Uint8Array[] | null): Request =>
  new Request("https://constellation.test/api/x", {
    method: "POST",
    headers: JSON_TYPE,
    ...(chunks === null
      ? {}
      : {
          duplex: "half",
          body: new ReadableStream<Uint8Array>({
            start(stream) {
              for (const chunk of chunks) stream.enqueue(chunk);
              stream.close();
            },
          }),
        }),
  });

/** Every chunk is one byte, as the slowest client sends it. */
const bytes = (data: Uint8Array): Uint8Array[] => Array.from(data, (byte) => Uint8Array.of(byte));

const outcome = async (read: () => Promise<unknown>): Promise<unknown> => {
  try {
    return await read();
  } catch (error) {
    return error instanceof HttpError ? error.status : "other";
  }
};

export function defineReadJsonScenario(where: string): void {
  describe(`readJson ${where}`, () => {
    const BOM = Uint8Array.of(0xef, 0xbb, 0xbf);
    const join = (...parts: Uint8Array[]): Uint8Array => Uint8Array.from(parts.flatMap((part) => [...part]));
    const cases: [string, Uint8Array | null][] = [
      ["an object", encode('{"a":1}')],
      ["multi-byte characters", encode('{"€":"日本語 🙂"}')],
      ["a byte order mark", join(BOM, encode('{"a":1}'))],
      ["a byte order mark alone", BOM],
      ["invalid UTF-8 in a string", join(encode('{"a":"'), Uint8Array.of(0xff, 0xc3), encode('"}'))],
      ["a cut character at the end", join(encode('{"a":1}'), Uint8Array.of(0xe2, 0x82))],
      ["an empty body", new Uint8Array()],
      ["no body", null],
      ["an array", encode("[1]")],
      ["null", encode("null")],
      ["a number", encode("1")],
      ["a truncated object", encode('{"a":')],
    ];

    it.each(cases)("reads %s as request.json() does, however it is split", async (_name, data) => {
      const whole = data === null ? null : [data];
      // What readJson did before it read the body itself.
      const expected = await outcome(async () => {
        const answer: unknown = await post(whole)
          .json()
          .catch(() => {
            throw new HttpError(400, "The body is not valid JSON");
          });
        if (typeof answer !== "object" || answer === null || Array.isArray(answer)) throw new HttpError(400, "not an object");
        return answer;
      });
      const splits = data === null ? [null] : [[data], bytes(data), [data.subarray(0, 1), data.subarray(1)], [new Uint8Array(), data]];
      for (const chunks of splits) expect(await outcome(() => readJson(post(chunks))), `${chunks?.length} chunks`).toEqual(expected);
    });

    it("strips one byte order mark, as the Fetch standard says, and no more", async () => {
      expect(await outcome(() => readJson(post([join(BOM, BOM, encode("{}"))])))).toBe(400);
    });

    it("keeps a character that is cut between two chunks", async () => {
      const data = encode('{"a":"€🙂"}');
      for (let cut = 1; cut < data.length; cut++)
        expect(await readJson(post([data.subarray(0, cut), data.subarray(cut)]))).toEqual({ a: "€🙂" });
    });

    it("counts bytes, not characters: a body of exactly `max` is read and one byte more is a 413", async () => {
      const body = encode('{"a":"€€€🙂"}');
      for (const chunks of [[body], bytes(body)]) {
        expect(await readJson(post(chunks), body.length)).toEqual({ a: "€€€🙂" });
        const refused = await outcome(() => readJson(post(chunks), body.length - 1));
        expect(refused).toBe(413);
      }
      // As characters it is short of the limit, so only a count of bytes refuses it.
      expect(new TextDecoder().decode(body).length).toBeLessThan(body.length - 1);
    });

    it("refuses a body over `max` when it is the second chunk, and does not read what comes after", async () => {
      let pulled = 0;
      const endless = new ReadableStream<Uint8Array>({
        pull(stream) {
          pulled += 1;
          stream.enqueue(encode(" ".repeat(100)));
        },
      });
      const init = { method: "POST", headers: JSON_TYPE, body: endless, duplex: "half" };
      const request = new Request("https://constellation.test/api/x", init);
      expect(await outcome(() => readJson(request, 250))).toBe(413);
      expect(pulled).toBeLessThan(10);
    });

    it("names the lower limit when a host refused the body by a higher or a lower one", async () => {
      for (const [host, max, named] of [
        [1000, 200, 200],
        [100, 200, 100],
      ] as const) {
        const body = new ReadableStream({ start: (stream) => stream.error(new BodyTooLargeError(host)) });
        const init = { method: "POST", headers: JSON_TYPE, body, duplex: "half" };
        const request = new Request("https://constellation.test/api/x", init);
        await expect(readJson(request, max)).rejects.toThrow(`more than ${named} bytes`);
      }
    });

    it("answers 415 before it reads the body, and 413 before 400", async () => {
      const unread = new Request("https://constellation.test/api/x", { method: "POST", body: "{}" });
      expect(await outcome(() => readJson(unread))).toBe(415);
      expect(unread.bodyUsed).toBe(false);
      // Too large wins over unreadable: it is what the caller has to change first.
      expect(await outcome(() => readJson(post([encode("not json at all")]), 5))).toBe(413);
      expect(await outcome(() => readJson(post([encode("not json")]), 100))).toBe(400);
    });
  });
}
