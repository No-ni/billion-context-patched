// The layer replaces provider config, so retain every upstream code and add
// both the legacy malformed-response retry and the 0.3 tool-argument default.
export function patchWrapperRetryPolicy(source) {
  let text = source;
  for (const id of ["llm-deepseek", "llm-deepseek-account"]) {
    const rows = [...text.matchAll(new RegExp("^- id: " + id + "\\r?\\n(?:(?!^- ).*(?:\\n|$))*", "gm"))];
    if (rows.length !== 1) throw new Error("retry policy: expected one " + id + " row");
    const row = rows[0][0];
    if (!/^      mode: normal\r?$/m.test(row)) throw new Error("retry policy: " + id + " mode changed");
    const lists = [...row.matchAll(/^      retryableCodes: \[([^\]\r\n]*)\](\r?)$/gm)];
    if (lists.length !== 1) throw new Error("retry policy: " + id + " whitelist changed");
    const codes = lists[0][1].split(",").map(code => code.trim());
    if (codes.some(code => !/^[A-Z][A-Z0-9_]*$/.test(code)) || new Set(codes).size !== codes.length) {
      throw new Error("retry policy: " + id + " invalid or duplicate codes");
    }
    for (const code of ["EMPTY_RESPONSE", "RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT", "INVALID_TOOL_ARGUMENTS", "MALFORMED_RESPONSE"]) {
      if (!codes.includes(code)) codes.push(code);
    }
    const next = row.replace(lists[0][0], "      retryableCodes: [" + codes.join(", ") + "]" + lists[0][2]);
    text = text.slice(0, rows[0].index) + next + text.slice(rows[0].index + row.length);
  }
  return text;
}
