/**
 * H.264 Annex B SPS normalization for zero-reorder low-latency hardware decoding.
 *
 * Opensteer's H.264 encoders all run with frame reordering disabled (no B-frames),
 * yet hardware encoders (notably Apple VideoToolbox) often omit SPS VUI
 * `bitstream_restriction_flag` / `max_num_reorder_frames`. Without an explicit
 * `max_num_reorder_frames = 0`, WebCodecs hardware decoders (e.g. Chromium
 * VideoToolbox) hold frames in a reorder DPB until more frames arrive or
 * `decoder.flush()` is forced.
 *
 * `normalizeH264ZeroReorder` rewrites any Annex B SPS NAL unit lacking
 * `max_num_reorder_frames = 0` so hardware decoders emit every frame immediately.
 * Already-compliant or unparseable payloads are returned untouched without copying.
 */

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);
const MAX_EXP_GOLOMB_ZEROS = 31;
// ITU-T H.264 Annex E: 0 signals no picture-byte / MB-bit cap, and log2 = 15 (the
// Annex E default when bitstream_restriction_flag is absent) covers 4K+ motion vectors.
const DEFAULT_LOG2_MAX_MV_LENGTH = 15;

interface AnnexBNal {
  readonly prefixStart: number;
  readonly nalStart: number;
  readonly nalEnd: number;
}

function splitPrefixNals(bytes: Uint8Array): {
  readonly nals: AnnexBNal[];
  readonly tailStart: number;
} {
  const nals: AnnexBNal[] = [];
  const len = bytes.length;
  let i = 0;
  let currentPrefixStart = -1;
  let currentNalStart = -1;

  while (i + 2 < len) {
    if (bytes[i] === 0 && bytes[i + 1] === 0) {
      let startCodeLen = 0;
      if (bytes[i + 2] === 1) {
        startCodeLen = 3;
      } else if (i + 3 < len && bytes[i + 2] === 0 && bytes[i + 3] === 1) {
        startCodeLen = 4;
      }
      if (startCodeLen > 0) {
        if (currentNalStart >= 0) {
          nals.push({
            prefixStart: currentPrefixStart,
            nalStart: currentNalStart,
            nalEnd: i,
          });
        }
        const nalStart = i + startCodeLen;
        if (nalStart < len) {
          const nalType = bytes[nalStart]! & 0x1f;
          // In Annex B access units, SPS NALs precede coded VCL slices (types 1..5);
          // stopping here avoids scanning hundreds of KB of compressed slice payload.
          if (nalType >= 1 && nalType <= 5) {
            return { nals, tailStart: i };
          }
        }
        currentPrefixStart = i;
        currentNalStart = nalStart;
        i = currentNalStart;
        continue;
      }
    }
    i += 1;
  }

  if (currentNalStart >= 0 && currentNalStart < len) {
    nals.push({
      prefixStart: currentPrefixStart,
      nalStart: currentNalStart,
      nalEnd: len,
    });
  }
  return { nals, tailStart: len };
}

/** Strips ITU-T H.264 §7.3.1 emulation-prevention bytes (`0x00 0x00 0x03`). */
export function unescapeH264Rbsp(nal: Uint8Array): Uint8Array {
  const out = new Uint8Array(nal.length);
  let write = 0;
  let zeros = 0;
  for (let i = 0; i < nal.length; i += 1) {
    const b = nal[i]!;
    if (zeros === 2 && b === 0x03) {
      zeros = 0;
      continue;
    }
    out[write++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return write === nal.length ? nal : out.subarray(0, write);
}

/** Inserts ITU-T H.264 §7.3.1 emulation-prevention bytes (`0x03`) into RBSP bytes. */
export function escapeH264Rbsp(rbsp: Uint8Array): Uint8Array {
  // Worst case: every 2 zero bytes insert 1 emulation-prevention byte.
  const out = new Uint8Array(rbsp.length + Math.ceil(rbsp.length / 2) + 1);
  let write = 0;
  let zeros = 0;
  for (let i = 0; i < rbsp.length; i += 1) {
    const b = rbsp[i]!;
    if (zeros === 2 && b <= 0x03) {
      out[write++] = 0x03;
      zeros = 0;
    }
    out[write++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, write);
}

class BitReader {
  readonly #bytes: Uint8Array;
  readonly #totalBits: number;
  pos = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
    this.#totalBits = bytes.length * 8;
  }

  readBit(): number {
    if (this.pos >= this.#totalBits) throw new RangeError("SPS truncated");
    const bit = (this.#bytes[this.pos >>> 3]! >>> (7 - (this.pos & 7))) & 1;
    this.pos += 1;
    return bit;
  }

  readBits(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i += 1) {
      value = value * 2 + this.readBit();
    }
    return value;
  }

  readUE(): number {
    let zeros = 0;
    while (this.readBit() === 0) {
      zeros += 1;
      if (zeros > MAX_EXP_GOLOMB_ZEROS) throw new RangeError("SPS ue(v) overflow");
    }
    if (zeros === 0) return 0;
    return 2 ** zeros - 1 + this.readBits(zeros);
  }

  readSE(): number {
    const code = this.readUE();
    return code & 1 ? (code + 1) >>> 1 : -(code >>> 1);
  }
}

class BitWriter {
  #bytes: number[] = [];
  #currentByte = 0;
  #bitsInCurrent = 0;

  writeBit(bit: number): void {
    this.#currentByte = (this.#currentByte << 1) | (bit & 1);
    this.#bitsInCurrent += 1;
    if (this.#bitsInCurrent === 8) {
      this.#bytes.push(this.#currentByte);
      this.#currentByte = 0;
      this.#bitsInCurrent = 0;
    }
  }

  writeBits(value: number, count: number): void {
    for (let i = count - 1; i >= 0; i -= 1) {
      this.writeBit((value >>> i) & 1);
    }
  }

  writeUE(value: number): void {
    const code = value + 1;
    let len = 0;
    for (let t = code; t > 1; t >>>= 1) len += 1;
    for (let i = 0; i < len; i += 1) this.writeBit(0);
    this.writeBits(code, len + 1);
  }

  copyBits(source: Uint8Array, startBit: number, endBit: number): void {
    for (let p = startBit; p < endBit; p += 1) {
      this.writeBit((source[p >>> 3]! >>> (7 - (p & 7))) & 1);
    }
  }

  finishRbsp(): Uint8Array {
    // rbsp_trailing_bits(): rbsp_stop_one_bit followed by zero alignment bits.
    this.writeBit(1);
    if (this.#bitsInCurrent > 0) {
      this.#bytes.push(this.#currentByte << (8 - this.#bitsInCurrent));
      this.#currentByte = 0;
      this.#bitsInCurrent = 0;
    }
    return Uint8Array.from(this.#bytes);
  }
}

function skipHrdParameters(reader: BitReader): void {
  const cpbCntMinus1 = reader.readUE();
  if (cpbCntMinus1 > 31) throw new RangeError("SPS HRD cpb_cnt overflow");
  reader.readBits(4); // bit_rate_scale
  reader.readBits(4); // cpb_size_scale
  for (let i = 0; i <= cpbCntMinus1; i += 1) {
    reader.readUE(); // bit_rate_value_minus1
    reader.readUE(); // cpb_size_value_minus1
    reader.readBit(); // cbr_flag
  }
  reader.readBits(5); // initial_cpb_removal_delay_length_minus1
  reader.readBits(5); // cpb_removal_delay_length_minus1
  reader.readBits(5); // dpb_output_delay_length_minus1
  reader.readBits(5); // time_offset_length
}

function writeBitstreamRestriction(writer: BitWriter, maxDecFrameBuffering: number): void {
  writer.writeBit(1); // bitstream_restriction_flag
  writer.writeBit(1); // motion_vectors_over_pic_boundaries_flag
  writer.writeUE(0); // max_bytes_per_pic_denom (no limit)
  writer.writeUE(0); // max_bits_per_mb_denom (no limit)
  writer.writeUE(DEFAULT_LOG2_MAX_MV_LENGTH); // log2_max_mv_length_horizontal
  writer.writeUE(DEFAULT_LOG2_MAX_MV_LENGTH); // log2_max_mv_length_vertical
  writer.writeUE(0); // max_num_reorder_frames = 0
  writer.writeUE(maxDecFrameBuffering); // max_dec_frame_buffering
}

/**
 * Rewrites one raw SPS NAL unit (without Annex B start code) so its VUI declares
 * `max_num_reorder_frames = 0`. Returns `null` if the SPS already declares zero
 * reordering or cannot be parsed cleanly.
 */
function patchSpsNalZeroReorder(nal: Uint8Array): Uint8Array | null {
  if (nal.length < 4 || (nal[0]! & 0x1f) !== 7) return null;
  try {
    const rbsp = unescapeH264Rbsp(nal);
    const reader = new BitReader(rbsp);
    reader.readBits(8); // nal_unit_header
    const profileIdc = reader.readBits(8);
    reader.readBits(8); // constraint_set flags + reserved
    reader.readBits(8); // level_idc
    reader.readUE(); // seq_parameter_set_id

    if (HIGH_PROFILES.has(profileIdc)) {
      const chromaFormatIdc = reader.readUE();
      if (chromaFormatIdc > 3) return null;
      if (chromaFormatIdc === 3) reader.readBit(); // separate_colour_plane_flag
      reader.readUE(); // bit_depth_luma_minus8
      reader.readUE(); // bit_depth_chroma_minus8
      reader.readBit(); // qpprime_y_zero_transform_bypass_flag
      if (reader.readBit() === 1) {
        const listCount = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < listCount; i += 1) {
          if (reader.readBit() === 1) {
            const size = i < 6 ? 16 : 64;
            let lastScale = 8;
            let nextScale = 8;
            for (let j = 0; j < size; j += 1) {
              if (nextScale !== 0) {
                nextScale = (lastScale + reader.readSE() + 256) & 0xff;
              }
              lastScale = nextScale === 0 ? lastScale : nextScale;
            }
          }
        }
      }
    }

    reader.readUE(); // log2_max_frame_num_minus4
    const pocType = reader.readUE();
    if (pocType === 0) {
      reader.readUE(); // log2_max_pic_order_cnt_lsb_minus4
    } else if (pocType === 1) {
      reader.readBit(); // delta_pic_order_always_zero_flag
      reader.readSE(); // offset_for_non_ref_pic
      reader.readSE(); // offset_for_top_to_bottom_field
      const cycleLen = reader.readUE();
      if (cycleLen > 255) return null;
      for (let i = 0; i < cycleLen; i += 1) reader.readSE();
    } else if (pocType !== 2) {
      return null;
    }

    const maxNumRefFrames = reader.readUE();
    reader.readBit(); // gaps_in_frame_num_value_allowed_flag
    reader.readUE(); // pic_width_in_mbs_minus1
    reader.readUE(); // pic_height_in_map_units_minus1
    if (reader.readBit() === 0) {
      reader.readBit(); // mb_adaptive_frame_field_flag
    }
    reader.readBit(); // direct_8x8_inference_flag
    if (reader.readBit() === 1) {
      reader.readUE(); // frame_crop_left_offset
      reader.readUE(); // frame_crop_right_offset
      reader.readUE(); // frame_crop_top_offset
      reader.readUE(); // frame_crop_bottom_offset
    }

    const maxDecBuffering = Math.max(1, maxNumRefFrames);
    const vuiFlagBit = reader.pos;
    const vuiPresent = reader.readBit();
    const writer = new BitWriter();

    if (vuiPresent === 0) {
      writer.copyBits(rbsp, 0, vuiFlagBit);
      writer.writeBit(1); // vui_parameters_present_flag
      writer.writeBit(0); // aspect_ratio_info_present_flag
      writer.writeBit(0); // overscan_info_present_flag
      writer.writeBit(0); // video_signal_type_present_flag
      writer.writeBit(0); // chroma_loc_info_present_flag
      writer.writeBit(0); // timing_info_present_flag
      writer.writeBit(0); // nal_hrd_parameters_present_flag
      writer.writeBit(0); // vcl_hrd_parameters_present_flag
      writer.writeBit(0); // pic_struct_present_flag
      writeBitstreamRestriction(writer, maxDecBuffering);
      return escapeH264Rbsp(writer.finishRbsp());
    }

    if (reader.readBit() === 1) {
      const aspectRatioIdc = reader.readBits(8);
      if (aspectRatioIdc === 255) {
        reader.readBits(16); // sar_width
        reader.readBits(16); // sar_height
      }
    }
    if (reader.readBit() === 1) reader.readBit(); // overscan_appropriate_flag
    if (reader.readBit() === 1) {
      reader.readBits(3); // video_format
      reader.readBit(); // video_full_range_flag
      if (reader.readBit() === 1) {
        reader.readBits(8); // colour_primaries
        reader.readBits(8); // transfer_characteristics
        reader.readBits(8); // matrix_coefficients
      }
    }
    if (reader.readBit() === 1) {
      reader.readUE(); // chroma_sample_loc_type_top_field
      reader.readUE(); // chroma_sample_loc_type_bottom_field
    }
    if (reader.readBit() === 1) {
      reader.readBits(32); // num_units_in_tick
      reader.readBits(32); // time_scale
      reader.readBit(); // fixed_frame_rate_flag
    }
    const nalHrdPresent = reader.readBit();
    if (nalHrdPresent === 1) skipHrdParameters(reader);
    const vclHrdPresent = reader.readBit();
    if (vclHrdPresent === 1) skipHrdParameters(reader);
    if (nalHrdPresent === 1 || vclHrdPresent === 1) {
      reader.readBit(); // low_delay_hrd_flag
    }
    reader.readBit(); // pic_struct_present_flag

    const restrictionFlagBit = reader.pos;
    if (reader.readBit() === 0) {
      writer.copyBits(rbsp, 0, restrictionFlagBit);
      writeBitstreamRestriction(writer, maxDecBuffering);
      return escapeH264Rbsp(writer.finishRbsp());
    }

    reader.readBit(); // motion_vectors_over_pic_boundaries_flag
    reader.readUE(); // max_bytes_per_pic_denom
    reader.readUE(); // max_bits_per_mb_denom
    reader.readUE(); // log2_max_mv_length_horizontal
    reader.readUE(); // log2_max_mv_length_vertical
    const reorderBit = reader.pos;
    const maxNumReorderFrames = reader.readUE();
    const existingDecBuffering = reader.readUE();
    if (maxNumReorderFrames === 0) return null;

    writer.copyBits(rbsp, 0, reorderBit);
    writer.writeUE(0); // max_num_reorder_frames = 0
    writer.writeUE(Math.max(maxDecBuffering, existingDecBuffering));
    return escapeH264Rbsp(writer.finishRbsp());
  } catch {
    return null;
  }
}

/**
 * Ensures every H.264 SPS NAL unit in an Annex B access unit declares
 * `max_num_reorder_frames = 0`. Returns the original `annexB` untouched
 * when no SPS needs modification.
 */
export function normalizeH264ZeroReorder(
  annexB: Uint8Array,
  // A wire writer can reserve its header in the same allocation or decline an oversized patch.
  allocate?: (length: number) => Uint8Array | null,
): Uint8Array {
  if (annexB.length < 8) return annexB;
  const { nals, tailStart } = splitPrefixNals(annexB);
  if (nals.length === 0) return annexB;

  let replacements: Map<number, Uint8Array> | null = null;
  for (let i = 0; i < nals.length; i += 1) {
    const unit = nals[i]!;
    if (unit.nalEnd <= unit.nalStart) continue;
    if ((annexB[unit.nalStart]! & 0x1f) !== 7) continue;
    const patched = patchSpsNalZeroReorder(annexB.subarray(unit.nalStart, unit.nalEnd));
    if (patched) {
      replacements ??= new Map();
      replacements.set(i, patched);
    }
  }
  if (!replacements) return annexB;

  const tailLen = annexB.length - tailStart;
  let totalBytes = nals[0]!.prefixStart + tailLen;
  for (let i = 0; i < nals.length; i += 1) {
    const unit = nals[i]!;
    const startCodeLen = unit.nalStart - unit.prefixStart;
    const bodyLen = replacements.get(i)?.length ?? unit.nalEnd - unit.nalStart;
    totalBytes += startCodeLen + bodyLen;
  }

  const out = allocate ? allocate(totalBytes) : new Uint8Array(totalBytes);
  if (!out) return annexB;
  let offset = 0;
  if (nals[0]!.prefixStart > 0) {
    out.set(annexB.subarray(0, nals[0]!.prefixStart), 0);
    offset = nals[0]!.prefixStart;
  }
  for (let i = 0; i < nals.length; i += 1) {
    const unit = nals[i]!;
    const startCode = annexB.subarray(unit.prefixStart, unit.nalStart);
    out.set(startCode, offset);
    offset += startCode.length;
    const body = replacements.get(i) ?? annexB.subarray(unit.nalStart, unit.nalEnd);
    out.set(body, offset);
    offset += body.length;
  }
  if (tailLen > 0) {
    out.set(annexB.subarray(tailStart), offset);
  }
  return out;
}
