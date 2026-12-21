// <bili-host-image-retirement>
// Preserve core identities, never pixels. A retired handle is an internal
// empty row; its image core carries the host's actual placeholder. Both old
// refs and block coverage survive even when the host joins the message text.
const __BILI_HOST_IMAGE_OFFLOAD = "[image omitted to fit request image limits; ";

function __biliRetirementPlainCore(message) {
  if (message.rawResponsesItem) {
    const item = message.rawResponsesItem;
    if (item.type !== "message" || item.role !== "user" ||
        Object.keys(item).some(key => !["type", "role", "content"].includes(key)) ||
        !(typeof item.content === "string" || Array.isArray(item.content) && item.content.every(part => {
          if (["input_text", "output_text"].includes(part?.type)) return typeof part.text === "string" &&
            Object.keys(part).every(key => ["type", "text"].includes(key));
          return message.imagePart === true && part?.type === "input_image" && typeof part.image_url === "string" &&
            Object.keys(part).every(key => ["type", "image_url", "detail"].includes(key));
        }))) return false;
  }
  if (message.imagePart === true) return message.role === "user" && !message.rawOpenaiContentParts?.length;
  if (message.imageBase64 || message.rawOpenaiContent || message.rawOpenaiContentParts?.length ||
      message.rawAnthropicBlock || message.rawResponseImagePart) return false;
  if (message.rawGoogleParts?.some(part => typeof part.text !== "string" || Object.keys(part).some(key => key !== "text"))) return false;
  return message.role === "user" && message.contentType === "text" && typeof message.text === "string";
}

function __biliRetirementGroups(messages) {
  const groups = [];
  const ids = new Set();
  for (const message of messages) {
    if (!Number.isInteger(message.wireIndex) || typeof message.id !== "string" || ids.has(message.id)) return null;
    ids.add(message.id);
    const last = groups[groups.length - 1];
    if (last?.wireIndex === message.wireIndex) last.messages.push(message);
    else {
      if (last && last.wireIndex >= message.wireIndex) return null;
      groups.push({ wireIndex: message.wireIndex, messages: [message] });
    }
  }
  return groups;
}

function __biliRetirementCoreEqual(previous, current) {
  if (!current) return false;
  const strip = message => {
    const copy = { ...message };
    delete copy.id;
    delete copy.ts;
    delete copy.ledgerSeq;
    return copy;
  };
  return JSON.stringify(strip(previous)) === JSON.stringify(strip(current));
}

function __biliRetirementTextCore(previous, text, wireIndex, tombstone = false) {
  return {
    id: previous.id, role: previous.role, contentType: previous.contentType, text, wireIndex,
    ...(Number.isFinite(previous.ts) ? { ts: previous.ts } : {}),
    ...(Number.isFinite(previous.ledgerSeq) ? { ledgerSeq: previous.ledgerSeq } : {}),
    ...(tombstone ? { __biliHostRetirementTombstone: true } : {}),
  };
}

function __biliRetirementImageEqual(previous, current) {
  if (!current || current.imagePart !== true || previous.role !== current.role) return false;
  const keys = ["imageBase64", "imageMediaType", "rawOpenaiContent", "rawGoogleParts", "rawAnthropicBlock", "rawResponseImagePart"];
  return keys.every(key => JSON.stringify(previous[key]) === JSON.stringify(current[key]));
}

function __biliRetirementImageIdentity(handle) {
  if (typeof handle.text !== "string") return null;
  const match = /^Image (sha256:[0-9a-f]{64}|"(?:\\.|[^"\\])*" \(sha256:[0-9a-f]{64}\)); request preview \d+x\d+px\./.exec(handle.text);
  if (!match) return null;
  if (match[1].startsWith('"')) {
    const name = match[1].slice(0, match[1].lastIndexOf(" (sha256:"));
    try { if (JSON.stringify(JSON.parse(name)) !== name) return null; }
    catch { return null; }
  }
  const suffix = handle.text.slice(match[0].length);
  if (suffix !== " It may be resized or re-encoded; source dimensions, format, and byte size may differ." &&
      __biliRetirementNormalizedAccess(suffix) !== suffix) return null;
  return match[1];
}

function __biliRetirementNormalizedAccess(text) {
  // The native access path is a JSON-quoted string and can contain ']'. Only
  // the complete native suffix closes the placeholder; arbitrary text cannot
  // hide a covered edit behind a matching attachment identity.
  const normalized = /^ Normalized copy \(read-only; may be resized or re-encoded\): ("(?:\\.|[^"\\])*") \(\d+x\d+px, image\/(png|jpeg|webp|gif)\)\. Source dimensions, format, and byte size may differ\. Copy to a writable path ending in \.(png|jpg|webp|gif) before editing\./.exec(text);
  if (!normalized || { png: "png", jpeg: "jpg", webp: "webp", gif: "gif" }[normalized[2]] !== normalized[3]) return null;
  try { if (JSON.stringify(JSON.parse(normalized[1])) !== normalized[1]) return null; }
  catch { return null; }
  return normalized[0];
}

function __biliRetirementPlaceholder(text, offset, identity) {
  const start = __BILI_HOST_IMAGE_OFFLOAD + identity + ".";
  if (typeof text !== "string" || !text.startsWith(start, offset)) return null;
  const tail = text.slice(offset + start.length);
  const unavailable = " No local normalized image path is available; ask the user to attach it again if needed.]";
  if (tail.startsWith(unavailable)) return start + unavailable;
  const normalized = __biliRetirementNormalizedAccess(tail);
  return normalized && tail[normalized.length] === "]" ? start + normalized + "]" : null;
}

// OpenAI PI moves tool pixels into a following user carrier, while the image
// handles stay in the tool text. Retirement returns placeholders to that text
// and can remove the entire carrier. Prove this joint run before shifting any
// later wire position; ordinary deletions must still fail.
function __biliRetirementToolCarrier(group) {
  if (!group?.messages.length) return false;
  const [caption, ...images] = group.messages;
  return caption.role === "user" &&
    (caption.text === "Attached image(s) from tool result:" || caption.__biliHostToolImageCarrier === true) &&
    __biliRetirementPlainCore(caption) && images.length > 0 &&
    images.every(message => message.role === "user" &&
      (message.imagePart === true || message.__biliHostRetirementTombstone === true) && __biliRetirementPlainCore(message));
}

function __biliRetirementToolBridge(group) {
  if (group?.messages.length !== 1) return false;
  const message = group.messages[0];
  return message.role === "assistant" && message.contentType === "text" &&
    (message.text === "I have processed the tool results." ||
      message.__biliHostToolImageBridge === true && message.__biliHostRetirementTombstone === true && message.text === "") &&
    Object.keys(message).every(key => ["id", "role", "contentType", "text", "wireIndex", "ts", "ledgerSeq",
      "__biliHostToolImageBridge", "__biliHostRetirementTombstone"].includes(key));
}

function __biliRetirementToolText(previous, current, handles) {
  if (!current || previous.role !== "tool" || current.role !== "tool" ||
      previous.contentType !== "tool-result" || typeof previous.text !== "string" || typeof current.text !== "string" ||
      !__biliRetirementCoreEqual(previous, { ...current, text: previous.text, wireIndex: previous.wireIndex })) return null;
  const pattern = /Image (sha256:[0-9a-f]{64}|"(?:\\.|[^"\\])*" \(sha256:[0-9a-f]{64}\)); request preview \d+x\d+px\.(?: It may be resized or re-encoded; source dimensions, format, and byte size may differ\.| Normalized copy \(read-only; may be resized or re-encoded\): "(?:\\.|[^"\\])*" \(\d+x\d+px, image\/(?:png|jpeg|webp|gif)\)\. Source dimensions, format, and byte size may differ\. Copy to a writable path ending in \.(?:png|jpg|webp|gif) before editing\.)/g;
  let oldAt = 0, newAt = 0;
  const consume = text => {
    if (!current.text.startsWith(text, newAt)) return false;
    newAt += text.length; return true;
  };
  for (const match of previous.text.matchAll(pattern)) {
    if (!consume(previous.text.slice(oldAt, match.index)) ||
        __biliRetirementImageIdentity({ text: match[0] }) !== match[1]) return null;
    let retired = false;
    if (!consume(match[0])) {
      const placeholder = __biliRetirementPlaceholder(current.text, newAt, match[1]);
      if (!placeholder) return null;
      newAt += placeholder.length; retired = true;
    }
    handles.push({ identity: match[1], retired });
    oldAt = match.index + match[0].length;
  }
  if (!consume(previous.text.slice(oldAt)) || newAt !== current.text.length) return null;
  return { ...current, id: previous.id, wireIndex: previous.wireIndex,
    ...(Number.isFinite(previous.ts) ? { ts: previous.ts } : {}) };
}

function __biliRetirementToolRun(oldGroups, newGroups, oldAt, newAt, skipped) {
  let toolEnd = oldAt;
  while (oldGroups[toolEnd]?.messages.every(message => message.role === "tool")) toolEnd++;
  const bridge = __biliRetirementToolBridge(oldGroups[toolEnd]) ? oldGroups[toolEnd] : null;
  const end = toolEnd + (bridge ? 1 : 0), carrier = oldGroups[end];
  if (!__biliRetirementToolCarrier(carrier)) return null;
  const messages = [], aliases = [], handles = [];
  for (let at = oldAt; at < toolEnd; at++) {
    const previous = oldGroups[at], current = newGroups[newAt + at - oldAt];
    if (previous.messages.length !== 1 || current?.messages.length !== 1 ||
        previous.wireIndex - skipped !== current.wireIndex) return { failed: true };
    const core = __biliRetirementToolText(previous.messages[0], current.messages[0], handles);
    if (!core) return { failed: true };
    messages.push(core); aliases.push([current.messages[0].id, core.id]);
  }
  const oldImages = carrier.messages.slice(1).filter(message => message.imagePart === true);
  if (oldImages.length !== handles.length) return { failed: true };
  const live = handles.filter(handle => !handle.retired);
  let consumed = toolEnd - oldAt, removed = 0;
  if (bridge) {
    const currentBridge = newGroups[newAt + consumed];
    const present = __biliRetirementToolBridge(currentBridge) &&
      currentBridge.messages[0].text === "I have processed the tool results.";
    // PI's requiresAssistantAfterToolResult inserts this exact, plain bridge.
    // It stays while a carrier/user follows and can disappear with all images.
    // No other assistant body, sidecar or position is eligible for omission.
    if (present ? currentBridge.wireIndex !== bridge.wireIndex - skipped : live.length > 0) return { failed: true };
    const previous = bridge.messages[0];
    messages.push({ ...__biliRetirementTextCore(previous, present ? currentBridge.messages[0].text : "", bridge.wireIndex, !present),
      __biliHostToolImageBridge: true });
    if (present) { aliases.push([currentBridge.messages[0].id, previous.id]); consumed++; }
    else removed++;
  }
  const current = newGroups[newAt + consumed];
  if (live.length && (!__biliRetirementToolCarrier(current) ||
      current.wireIndex !== carrier.wireIndex - skipped - removed ||
      current.messages.length !== live.length + 1 ||
      current.messages[0].text !== "Attached image(s) from tool result:")) return { failed: true };
  if (!live.length && __biliRetirementToolCarrier(current)) return { failed: true };
  const caption = carrier.messages[0];
  messages.push({ ...__biliRetirementTextCore(caption, live.length ? current.messages[0].text : "", carrier.wireIndex, !live.length),
    __biliHostToolImageCarrier: true });
  if (live.length) aliases.push([current.messages[0].id, caption.id]);
  let handleAt = 0, liveAt = 1, retired = 0;
  for (const previous of carrier.messages.slice(1)) {
    if (previous.__biliHostRetirementTombstone === true) {
      messages.push(__biliRetirementTextCore(previous, "", carrier.wireIndex, true));
    } else if (handles[handleAt++].retired) {
      messages.push(__biliRetirementTextCore(previous, "", carrier.wireIndex, true)); retired++;
    } else {
      const incoming = current.messages[liveAt++];
      if (!__biliRetirementImageEqual(previous, incoming)) return { failed: true };
      messages.push({ ...incoming, id: previous.id, wireIndex: carrier.wireIndex,
        ...(Number.isFinite(previous.ts) ? { ts: previous.ts } : {}) });
      aliases.push([incoming.id, previous.id]);
    }
  }
  return { messages, aliases, retired, oldEnd: end,
    consumed: consumed + (live.length ? 1 : 0), skipped: removed + (live.length ? 0 : 1) };
}

function __biliRetirementUserGroup(previous, current, separator) {
  if (previous.some(message => !__biliRetirementPlainCore(message)) ||
      current.some(message => !__biliRetirementPlainCore(message))) return null;
  const tokens = [];
  for (const message of current) {
    if (message.__biliHostRetirementTombstone === true) continue;
    if (message.imagePart === true) tokens.push({ image: message });
    else if (message.text) {
      const last = tokens[tokens.length - 1];
      if (last && last.text !== undefined) last.text += message.text;
      else tokens.push({ text: message.text });
    }
  }
  let at = 0, offset = 0, visible = 0, retired = 0;
  const out = [];
  const aliases = [];
  const consume = text => {
    if (!text) return true;
    const token = tokens[at];
    if (typeof token?.text !== "string" || !token.text.startsWith(text, offset)) return false;
    offset += text.length;
    if (offset === token.text.length) { at++; offset = 0; }
    return true;
  };
  for (let index = 0; index < previous.length; index++) {
    const message = previous[index];
    if (message.__biliHostRetirementTombstone === true) {
      out.push(__biliRetirementTextCore(message, "", current[0].wireIndex, true));
      continue;
    }
    const prefix = visible++ > 0 ? separator : "";
    if (!consume(prefix)) return null;
    const image = previous[index + 1];
    const identity = image?.imagePart === true ? __biliRetirementImageIdentity(message) : null;
    if (identity !== null) {
      const saved = { at, offset };
      if (consume(message.text) && __biliRetirementImageEqual(image, tokens[at]?.image) && offset === 0) {
        out.push(__biliRetirementTextCore(message, prefix + message.text, current[0].wireIndex));
        const live = tokens[at++].image;
        out.push({ ...live, id: image.id, ...(Number.isFinite(image.ts) ? { ts: image.ts } : {}) });
        aliases.push([live.id, image.id]);
      } else {
        at = saved.at; offset = saved.offset;
        const token = tokens[at];
        const placeholder = __biliRetirementPlaceholder(token?.text, offset, identity);
        if (!placeholder) return null;
        if (!consume(placeholder)) return null;
        out.push(__biliRetirementTextCore(message, "", current[0].wireIndex, true));
        out.push(__biliRetirementTextCore(image, prefix + placeholder, current[0].wireIndex));
        retired++;
      }
      index++;
    } else {
      if (message.imagePart === true || !consume(message.text)) return null;
      out.push(__biliRetirementTextCore(message, prefix + message.text, current[0].wireIndex));
    }
  }
  if (at !== tokens.length || offset !== 0) return null;
  if (separator && retired === 0) return null;
  // A joined text core has one host id. Its first visible stable core is the
  // alias; every original ref still points at its own preserved core row.
  const first = out.find(message => message.__biliHostRetirementTombstone !== true);
  if (first) aliases.push([current[0].id, first.id]);
  return { messages: out, retired, aliases };
}

function __biliRetirementStoredMessages(session) {
  if (!session.lastMessagesFolded && session.lastMessages?.length) return session.lastMessages;
  const rows = getStore()?.unifiedTailViewRows(session.id);
  const savedOrder = session.metadata[METADATA_ORDER];
  if (savedOrder !== undefined && savedOrder !== null && !Array.isArray(savedOrder)) return null;
  // Short histories and the first post-fold turn need not have a fold order.
  // The full persisted live rows are still ordered evidence, as in B32.
  const summaryIds = new Set(session.state.blocks.filter(block => block.active && !block.retired)
    .map(block => "acp_summary_" + block.blockId));
  const order = (savedOrder?.length ? savedOrder : (rows ?? []).map(row => row.msgId))
    .filter(id => !summaryIds.has(id));
  if (!rows?.length || !Array.isArray(order) || !order.length || order.length >= MAX_ORDER) return null;
  const wanted = new Set(order);
  if (wanted.size !== order.length) return null;
  const byId = new Map();
  for (const row of rows) {
    if (!wanted.has(row.msgId)) continue;
    const previous = parseRow(row.content, row.seq, row.ts);
    if (!previous) return null;
    const known = byId.get(row.msgId);
    if (!known || row.seq > known.seq) byId.set(row.msgId, { seq: row.seq, message: previous });
  }
  if (byId.size !== wanted.size) return null;
  return order.map(id => byId.get(id).message);
}

function __biliHostImageRetirement(session, incoming, log) {
  if (!incoming.some(message => typeof message.text === "string" && message.text.includes(__BILI_HOST_IMAGE_OFFLOAD))) return null;
  const fallback = { messages: incoming, verified: false, retired: 0 };
  const refuse = reason => {
    log?.("debug", `[${session.id}] [image-retirement] continuity not proved (${reason}); using the host projection`);
    return fallback;
  };
  try {
    const stored = __biliRetirementStoredMessages(session);
    if (!stored?.length || stored.length >= MAX_ORDER || incoming.length >= MAX_ORDER) return refuse("missing or bounded history");
    const oldGroups = __biliRetirementGroups(stored);
    const newGroups = __biliRetirementGroups(incoming);
    if (!oldGroups || !newGroups) return refuse("incomplete wire groups");
    const messages = [], aliases = [];
    let retired = 0, tombstones = 0, newAt = 0, skipped = 0;
    for (let index = 0; index < oldGroups.length; index++) {
      const oldGroup = oldGroups[index];
      const toolRun = oldGroup.messages.every(message => message.role === "tool")
        ? __biliRetirementToolRun(oldGroups, newGroups, index, newAt, skipped) : null;
      if (toolRun) {
        if (toolRun.failed) return refuse("tool image run at wire " + oldGroup.wireIndex);
        messages.push(...toolRun.messages); aliases.push(...toolRun.aliases);
        retired += toolRun.retired;
        tombstones += toolRun.messages.filter(message => message.__biliHostRetirementTombstone === true).length;
        newAt += toolRun.consumed; skipped += toolRun.skipped; index = toolRun.oldEnd;
        continue;
      }
      const incomingGroup = newGroups[newAt++];
      if (!incomingGroup || oldGroup.wireIndex - skipped !== incomingGroup.wireIndex) return refuse("wire position " + index);
      const newGroup = { ...incomingGroup, wireIndex: oldGroup.wireIndex,
        messages: incomingGroup.messages.map(message => ({ ...message, wireIndex: oldGroup.wireIndex })) };
      let matched;
      if (oldGroup.messages.every(message => message.role === "user")) {
        matched = __biliRetirementUserGroup(oldGroup.messages, newGroup.messages, "");
        // PI joins an all-text OpenAI message with newlines. Only that concrete
        // shape may introduce separators, and only during a new retirement.
        if (!matched && newGroup.messages.length === 1 && newGroup.messages[0].imagePart !== true) {
          matched = __biliRetirementUserGroup(oldGroup.messages, newGroup.messages, "\n");
        }
      } else {
        const current = newGroup.messages;
        const cores = [];
        let position = 0;
        for (const previous of oldGroup.messages) {
          if (__biliRetirementCoreEqual(previous, current[position])) {
            const message = current[position++];
            cores.push({ ...message, id: previous.id, ...(Number.isFinite(previous.ts) ? { ts: previous.ts } : {}) });
            aliases.push([message.id, previous.id]);
          } else if (previous.role === "assistant" && previous.contentType === "reasoning" &&
                     current[position]?.contentType !== "reasoning") {
            cores.push(__biliRetirementTextCore(previous, "", newGroup.wireIndex, true));
          } else return refuse("non-user core at wire " + oldGroup.wireIndex);
        }
        if (position !== current.length) return refuse("non-user group length at wire " + oldGroup.wireIndex);
        matched = { messages: cores, retired: 0, aliases: [] };
      }
      if (!matched) return refuse("user group at wire " + oldGroup.wireIndex + "; previous=" + oldGroup.messages.length + " current=" + newGroup.messages.length);
      messages.push(...matched.messages);
      aliases.push(...matched.aliases);
      retired += matched.retired;
      tombstones += matched.messages.filter(message => message.__biliHostRetirementTombstone === true).length;
    }
    const refs = session.state.messageRefs;
    const appended = newGroups.slice(newAt).flatMap(group => group.messages);
    const occupied = new Set(messages.map(message => message.id));
    const reserved = new Set([...occupied, ...appended.map(message => message.id)]);
    for (const incomingMessage of appended) {
      let id = incomingMessage.id;
      // The host's occurrence counter restarts from its current wire. Removing
      // an earlier carrier can reissue a generated id to a new appended carrier
      // or image. Keep every older owner and mint a fresh occurrence id; never
      // alias the new message to the older ref, including a persisted alias.
      if (occupied.has(id) || refs.byRaw[id] !== undefined) {
        const generated = /^(h_[0-9a-f]{16})(?:_(\d+))?$/.exec(id);
        if (!generated) return refuse("reused appended host id " + id);
        let occurrence = Number(generated[2] ?? 0) + 1;
        do {
          if (!Number.isSafeInteger(occurrence)) return refuse("unbounded appended host occurrence " + id);
          id = generated[1] + "_" + occurrence++;
        }
        while (reserved.has(id) || refs.byRaw[id] !== undefined);
      }
      occupied.add(id); reserved.add(id);
      messages.push({ ...incomingMessage, id, wireIndex: incomingMessage.wireIndex + skipped });
    }
    const preservedIds = new Set(messages.map(message => message.id));
    if (preservedIds.size !== messages.length) {
      const seen = new Set(), duplicates = [];
      for (const message of messages) {
        if (seen.has(message.id) && duplicates.length < 5) duplicates.push(message.id + "@" + message.wireIndex);
        seen.add(message.id);
      }
      return refuse("duplicate preserved core ids " + duplicates.join(","));
    }
    // No partial mutation: validate aliases before changing the refs or clock.
    const targets = new Map();
    for (const [alias, stable] of aliases) {
      const ref = refs.byRaw[stable];
      // Removing a fragment can reissue its host/core id to another occurrence.
      // Every preserved core keeps its original ref. External host ids must
      // agree with any existing alias; the proof already rebuilt canonical rows.
      if (alias === stable || preservedIds.has(alias) || typeof ref !== "string" || ref === BLOCKED_REF) continue;
      if (refs.byRaw[alias] !== undefined && refs.byRaw[alias] !== ref ||
          targets.has(alias) && targets.get(alias) !== ref) return refuse("conflicting external alias " + alias);
      targets.set(alias, ref);
    }
    // The proved messages already carry their canonical IDs. Extra byRaw-only
    // aliases have no transcript row and create false ref-body gaps in B28.
    // Preserve all existing mappings and reject conflicts above, without
    // manufacturing new aliases for the current host projection.
    for (const message of messages) {
      const stamp = session.state.tsStamps?.[message.id];
      if (Number.isFinite(stamp)) message.ts = stamp;
    }
    if (retired) markDirty(session);
    if (retired) log?.("info", `[${session.id}] [image-retirement] accepted ${retired} host-offloaded occurrence(s); preserved core refs and compression blocks, no pixels restored`);
    return { messages, verified: true, retired, tombstones };
  } catch (error) {
    log?.("debug", `[${session.id}] [image-retirement] continuity not proved: ${error?.message ?? String(error)}; using the host projection`);
    return fallback;
  }
}
// </bili-host-image-retirement>
