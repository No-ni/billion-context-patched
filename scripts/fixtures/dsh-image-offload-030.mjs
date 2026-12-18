// Read-only reference excerpts from the installed DSH 0.3.0-rc.1 packages.
// These preserve the old minimum-offload behavior for offline negative replay.
// Production never imports this fixture. Host checks use actual selected modules.

// @deepseek-ai/dsh-llm/lib/index.js — offloadedImagePrefixCount
// SHA-256 of the original function: 6c30b3bd3c2ccfc704e8f4d90480460efdae4ca66ad3df645d39aec3f35b3c68
export function offloadedImagePrefixCount(lengths, budget) {
	const total = lengths.reduce((sum, bytes) => sum + bytes, 0);
	const excessCount = budget.maxImages === void 0 ? 0 : Math.max(0, lengths.length - budget.maxImages);
	const excessBytes = budget.maxBytes === void 0 ? 0 : Math.max(0, total - budget.maxBytes);
	if (excessCount === 0 && excessBytes === 0) return 0;
	const countQuantum = budget.countQuantum ?? 1;
	const byteQuantum = budget.byteQuantum ?? 1;
	const removeCount = excessCount === 0 ? 0 : Math.ceil(excessCount / countQuantum) * countQuantum;
	const removeBytes = excessBytes === 0 ? 0 : Math.ceil(excessBytes / byteQuantum) * byteQuantum;
	let count = 0;
	let removedBytes = 0;
	for (const imageBytes of lengths) {
		if (count >= removeCount && (removeBytes === 0 || (byteQuantum === 1 ? removedBytes >= removeBytes : removedBytes > removeBytes))) break;
		removedBytes += imageBytes;
		count += 1;
	}
	return count;
}

// @deepseek-ai/dsh-compaction-image-offload/lib/index.js — offloadOldestImages
// SHA-256 of the original function: 9219fc31e414a4c2264226ba2e04b2219089b7b9b4f7e9bf3aa0f3cf0473a3dd
export function offloadOldestImages(session, sourceEventSeqs, count) {
	const targets = [];
	for (const seq of sourceEventSeqs) {
		if (count === 0) break;
		const event = session.eventAt(seq);
		if (event.type !== "user/message" && event.type !== "tool/result") continue;
		const message = session.deriveEventMessage(event);
		const imageIndexes = [];
		let imageIndex = 0;
		const visit = (blocks) => {
			for (const block of blocks) {
				if (count === 0) break;
				if (block.type === "image") {
					if (block.offloaded !== true) {
						imageIndexes.push(imageIndex);
						count -= 1;
					}
					imageIndex += 1;
				}
			}
		};
		visit(message.content);
		if (imageIndexes.length > 0) targets.push({
			seq,
			imageIndexes
		});
	}
	if (targets.length === 0) return false;
	session.append("image/offload", { targets });
	return true;
}

