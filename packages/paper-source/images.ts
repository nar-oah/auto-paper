// Check container structure and dimensions without decoding user-supplied pixels.
function pngDimensions(bytes: ArrayBuffer) {
	const data = new DataView(bytes);
	if (
		bytes.byteLength < 33 ||
		data.getUint32(0) !== 0x89_50_4e_47 ||
		data.getUint32(4) !== 0x0d_0a_1a_0a
	) {
		return null;
	}
	const ihdr = 0x49_48_44_52;
	const idat = 0x49_44_41_54;
	const iend = 0x49_45_4e_44;
	const width = data.getUint32(16);
	const height = data.getUint32(20);
	if (data.getUint32(8) !== 13 || data.getUint32(12) !== ihdr || !width || !height) {
		return null;
	}
	let offset = 33;
	let hasData = false;
	while (offset + 12 <= bytes.byteLength) {
		const length = data.getUint32(offset);
		const type = data.getUint32(offset + 4);
		offset += length + 12; // length, type, payload and CRC
		if (type === idat && length) {
			hasData = true;
		}
		if (type === iend) {
			return hasData && length === 0 && offset === bytes.byteLength
				? { type: "png" as const, width, height }
				: null;
		}
	}
	return null;
}

function jpegDimensions(bytes: ArrayBuffer) {
	const data = new Uint8Array(bytes);
	if (data[0] !== 0xff || data[1] !== 0xd8 || data.at(-2) !== 0xff || data.at(-1) !== 0xd9) {
		return null;
	}
	const view = new DataView(bytes);
	let offset = 2;
	let width = 0;
	let height = 0;
	while (data[offset] === 0xff) {
		while (data[offset] === 0xff) {
			offset++;
		}
		const marker = data[offset++];
		if (offset + 2 > data.length) {
			return null;
		}
		const length = view.getUint16(offset);
		const end = offset + length;
		if (length < 2 || end > data.length - 2) {
			return null;
		}
		// SOF markers carry a fixed header followed by three bytes per component.
		if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
			if (length < 11 || length !== 8 + 3 * data[offset + 7]) {
				return null;
			}
			height = view.getUint16(offset + 3);
			width = view.getUint16(offset + 5);
			if (!width || !height) {
				return null;
			}
		}
		if (marker === 0xda) {
			// SOS must be followed by scan data, not another marker (FF 00 is escaped data).
			return width &&
				height &&
				length >= 8 &&
				length === 6 + 2 * data[offset + 2] &&
				end < data.length - 2 &&
				(data[end] !== 0xff || data[end + 1] === 0)
				? { type: "jpg" as const, width, height }
				: null;
		}
		offset = end;
	}
	return null;
}

export function imageDimensions(path: string, bytes: ArrayBuffer) {
	if (/\.png$/i.test(path)) {
		return pngDimensions(bytes);
	}
	return /\.jpe?g$/i.test(path) ? jpegDimensions(bytes) : null;
}
