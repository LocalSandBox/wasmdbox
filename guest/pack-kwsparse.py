#!/usr/bin/env python3
"""Pack a sparse ext4 file into unkernel's gzipped KWSPARS1 sparse format."""
import gzip
import os
import struct
import sys

BLOCK_SIZE = 4096


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit("Usage: pack-kwsparse.py <input.ext4> <output.kwsparse.gz>")
    src_path, dst_path = sys.argv[1], sys.argv[2]
    size = os.path.getsize(src_path)
    zero_block = b"\x00" * BLOCK_SIZE
    indices: list[int] = []
    blocks: list[bytes] = []

    with open(src_path, "rb") as f:
        pos = 0
        while pos < size:
            try:
                pos = os.lseek(f.fileno(), pos, os.SEEK_DATA)
            except OSError:
                break
            end = os.lseek(f.fileno(), pos, os.SEEK_HOLE)
            pos = (pos // BLOCK_SIZE) * BLOCK_SIZE
            while pos < end:
                f.seek(pos)
                data = f.read(BLOCK_SIZE)
                if len(data) < BLOCK_SIZE:
                    data += b"\x00" * (BLOCK_SIZE - len(data))
                if data != zero_block:
                    indices.append(pos // BLOCK_SIZE)
                    blocks.append(data)
                pos += BLOCK_SIZE

    header = (
        b"KWSPARS1"
        + struct.pack("<QII", size, BLOCK_SIZE, len(indices))
        + b"".join(struct.pack("<Q", idx) for idx in indices)
    )
    with gzip.GzipFile(dst_path, "wb", compresslevel=9, mtime=0) as out:
        out.write(header)
        for blk in blocks:
            out.write(blk)


if __name__ == "__main__":
    main()
