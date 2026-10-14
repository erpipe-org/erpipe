import { describe, expect, it } from "vitest";
import { parseMethodResponse } from "./parse";

describe("parseMethodResponse", () => {
  it("preserves string text and decodes XML characters exactly once", () => {
    const response = (value: string) => `<methodResponse><params><param><value><string>${value}</string></value></param></params></methodResponse>`;
    expect(parseMethodResponse(response(" 0900000016 "))).toBe(" 0900000016 ");
    expect(parseMethodResponse(response("&lt;p&gt;Native gated update&lt;/p&gt; &amp; &#39; &#x1F600;"))).toBe("<p>Native gated update</p> & ' 😀");
    expect(parseMethodResponse(response("&amp;lt;p&amp;gt;"))).toBe("&lt;p&gt;");
  });
  it("rejects entity definitions instead of expanding untrusted XML", () => {
    expect(() => parseMethodResponse('<!DOCTYPE methodResponse [<!ENTITY x "secret">]><methodResponse/>')).toThrow(/DTD|entity/i);
  });
  it("parses int", () => {
    const xml = `<?xml version="1.0"?><methodResponse><params><param><value><int>2</int></value></param></params></methodResponse>`;
    expect(parseMethodResponse(xml)).toBe(2);
  });

  it("parses array of structs", () => {
    const xml = `<?xml version="1.0"?>
<methodResponse>
<params>
<param>
<value><array><data>
<value><struct>
<member><name>id</name><value><int>1</int></value></member>
<member><name>name</name><value><string>A</string></value></member>
</struct></value>
<value><struct>
<member><name>id</name><value><int>2</int></value></member>
<member><name>name</name><value><string>B</string></value></member>
</struct></value>
</data></array></value>
</param>
</params>
</methodResponse>`;
    expect(parseMethodResponse(xml)).toEqual([
      { id: 1, name: "A" },
      { id: 2, name: "B" },
    ]);
  });

  it("defines __proto__ as an own property without mutating prototype", () => {
    const xml = `<?xml version="1.0"?><methodResponse><params><param><value><struct>
<member><name>__proto__</name><value><struct><member><name>polluted</name><value><boolean>1</boolean></value></member></struct></value></member>
<member><name>id</name><value><int>1</int></value></member>
</struct></value></param></params></methodResponse>`;
    const parsed = parseMethodResponse(xml) as Record<string, unknown>;
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect((parsed as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
    expect(parsed.id).toBe(1);
  });
});
