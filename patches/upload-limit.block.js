// <bili-upload-limit>
// Upload/body limits remain independent of image retirement and token windows.
function __biliUploadLimitReject(status, bodyText) {
  if (status !== 413 || typeof bodyText !== "string" || bodyText.length === 0) return false;
  return /(?:upload[_\s-]?limit|upload size|entity too large|payload too large|request body (?:is )?too large|body too large|content too large|maximum upload|exceeds the (?:maximum )?(?:upload|body|request) (?:size|limit)|\u8bf7\u6c42\u4f53[^\uff0c\u3002\uff1b,;]{0,12}(?:\u8fc7\u5927|\u8d85\u9650|\u8d85\u8fc7|\u592a\u957f)|\u4e0a\u4f20[^\uff0c\u3002\uff1b,;]{0,12}(?:\u5927\u5c0f|\u9650\u5236|\u8d85\u9650|\u8fc7\u5927)|\u8d85\u8fc7[^\uff0c\u3002\uff1b,;]{0,12}(?:\u4e0a\u4f20|\u8bf7\u6c42\u4f53)(?:\u5927\u5c0f|\u9650\u5236)?)/i.test(bodyText);
}

function __biliUploadRefoldTarget(body, window, lastInputTokens, ratio) {
  const limit = Number.isFinite(window) && window > 0 ? Math.floor(window) : 0;
  const estimated = Math.max(1, Math.floor((typeof body === "string" ? Buffer.byteLength(body) : 0) / 4));
  let base = estimated;
  if (limit > 0 && base > limit) base = limit;
  const billed = Number.isFinite(lastInputTokens) && lastInputTokens > 0 ? Math.floor(lastInputTokens) : 0;
  if (billed > 0 && billed < base) base = billed;
  let target = Math.floor(base * ratio);
  if (limit > 0 && target >= limit) target = limit - 1;
  return Math.max(1024, target);
}
// </bili-upload-limit>
