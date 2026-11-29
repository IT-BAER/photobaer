use super::*;

enum V {
    B(Vec<u8>),
    S(Vec<u16>),
    L(Vec<u32>),
    SR(Vec<f64>),
    R(Vec<f64>),
}

// A little-endian TIFF with one IFD: `blobs` are the strips or tiles (`tags`: offsets and byte counts).
fn tiff(blobs: &[Vec<u8>], mut entries: Vec<(u16, V)>, tags: (u16, u16)) -> Vec<u8> {
    let mut out = b"II*\0\0\0\0\0".to_vec();
    let (mut offs, mut counts) = (vec![], vec![]);
    for b in blobs {
        offs.push(out.len() as u32);
        counts.push(b.len() as u32);
        out.extend(b);
        if out.len() % 2 == 1 {
            out.push(0);
        }
    }
    entries.push((tags.0, V::L(offs)));
    entries.push((tags.1, V::L(counts)));
    entries.sort_by_key(|e| e.0);
    let ifd = out.len();
    out[4..8].copy_from_slice(&(ifd as u32).to_le_bytes());
    let extra = ifd + 2 + entries.len() * 12 + 4;
    let (mut dir, mut tail) = ((entries.len() as u16).to_le_bytes().to_vec(), vec![]);
    for (tag, v) in entries {
        let (typ, bytes, count): (u16, Vec<u8>, usize) = match v {
            V::B(v) => (1, v.clone(), v.len()),
            V::S(v) => (3, v.iter().flat_map(|x| x.to_le_bytes()).collect(), v.len()),
            V::L(v) => (4, v.iter().flat_map(|x| x.to_le_bytes()).collect(), v.len()),
            V::SR(v) => (10, v.iter().flat_map(|x| [((x * 1e6).round() as i32).to_le_bytes(), 1_000_000i32.to_le_bytes()].concat()).collect(), v.len()),
            V::R(v) => (5, v.iter().flat_map(|x| [((x * 1e6).round() as u32).to_le_bytes(), 1_000_000u32.to_le_bytes()].concat()).collect(), v.len()),
        };
        dir.extend(tag.to_le_bytes());
        dir.extend(typ.to_le_bytes());
        dir.extend((count as u32).to_le_bytes());
        if bytes.len() <= 4 {
            dir.extend(bytes.iter().copied().chain(std::iter::repeat(0)).take(4));
        } else {
            dir.extend(((extra + tail.len()) as u32).to_le_bytes());
            tail.extend(bytes);
        }
    }
    dir.extend(0u32.to_le_bytes());
    out.extend(dir);
    out.extend(tail);
    out
}

// A lossless JPEG (predictor 1) of `x` x `y` px with `nf` interleaved components; every
// difference category has a 5-bit code equal to its number.
fn lj92(data: &[u16], x: usize, y: usize, nf: usize, prec: u8) -> Vec<u8> {
    let mut o = vec![0xFF, 0xD8, 0xFF, 0xC3];
    o.extend(((8 + 3 * nf) as u16).to_be_bytes());
    o.push(prec);
    o.extend((y as u16).to_be_bytes());
    o.extend((x as u16).to_be_bytes());
    o.push(nf as u8);
    (0..nf).for_each(|c| o.extend([c as u8 + 1, 0x11, 0]));
    let mut counts = [0u8; 16];
    counts[4] = 17;
    o.extend([0xFF, 0xC4, 0, 36, 0]);
    o.extend(counts);
    o.extend(0..17u8);
    o.extend([0xFF, 0xDA]);
    o.extend(((6 + 2 * nf) as u16).to_be_bytes());
    o.push(nf as u8);
    (0..nf).for_each(|c| o.extend([c as u8 + 1, 0]));
    o.extend([1, 0, 0]);
    let (mut acc, mut n) = (0u64, 0u32);
    let mut put = |o: &mut Vec<u8>, v: u32, len: u32| {
        acc = (acc << len) | u64::from(v);
        n += len;
        while n >= 8 {
            n -= 8;
            let b = (acc >> n) as u8;
            o.push(b);
            if b == 0xFF {
                o.push(0);
            }
        }
    };
    let w = x * nf;
    for row in 0..y {
        for col in 0..x {
            for c in 0..nf {
                let k = row * w + col * nf + c;
                let pred = if row == 0 && col == 0 { 1 << (prec - 1) } else if col == 0 { i32::from(data[k - w]) } else { i32::from(data[k - nf]) };
                let d = i32::from(data[k]) - pred;
                let s = if d == 0 { 0 } else { 32 - d.unsigned_abs().leading_zeros() };
                put(&mut o, s, 5);
                if s > 0 {
                    put(&mut o, ((if d < 0 { d - 1 } else { d }) as u32) & ((1 << s) - 1), s);
                }
            }
        }
    }
    put(&mut o, 0x7F, 7);
    o.extend([0xFF, 0xD9]);
    o
}

fn srgb_from_xyz() -> Vec<f64> {
    inv(&XYZ_FROM_SRGB).unwrap().concat()
}

// A Bayer DNG (RGGB, black 100, white 4100) whose sensor reads 0.25 on red and 0.5 elsewhere;
// with AsShotNeutral 0.5 1 1 that is a neutral 0.5 gray.
fn bayer_dng(w: usize, h: usize, data: Vec<Vec<u8>>, comp: u32, tile: Option<(u32, u32)>, extra: Vec<(u16, V)>) -> Vec<u8> {
    let mut e = vec![
        (254, V::L(vec![0])),
        (256, V::L(vec![w as u32])),
        (257, V::L(vec![h as u32])),
        (258, V::S(vec![16])),
        (259, V::S(vec![comp as u16])),
        (262, V::S(vec![32803])),
        (277, V::S(vec![1])),
        (33421, V::S(vec![2, 2])),
        (33422, V::B(vec![0, 1, 1, 2])),
        (50706, V::B(vec![1, 4, 0, 0])),
        (50714, V::L(vec![100])),
        (50717, V::L(vec![4100])),
        (50721, V::SR(srgb_from_xyz())),
        (50728, V::R(vec![0.5, 1.0, 1.0])),
    ];
    let tags = if let Some((tw, th)) = tile {
        e.push((322, V::L(vec![tw])));
        e.push((323, V::L(vec![th])));
        (324, 325)
    } else {
        e.push((278, V::L(vec![h as u32])));
        (273, 279)
    };
    e.extend(extra);
    tiff(&data, e, tags)
}

fn mosaic(w: usize, h: usize) -> Vec<u16> {
    (0..w * h).map(|i| if (i / w) % 2 == 0 && (i % w) % 2 == 0 { 1100 } else { 2100 }).collect()
}

fn assert_gray(r: &Raw) {
    // 0.5 linear is 0.7354 sRGB-encoded.
    let want = (0.735_357 * 65535.0) as i32;
    for v in &r.rgb {
        assert!((i32::from(*v) - want).abs() < 200, "{v} vs {want}");
    }
}

#[test]
fn dng_bayer_uncompressed_strip() {
    let (w, h) = (6, 4);
    let bytes: Vec<u8> = mosaic(w, h).iter().flat_map(|v| v.to_le_bytes()).collect();
    let r = decode(&bayer_dng(w, h, vec![bytes], 1, None, vec![])).unwrap();
    assert_eq!((r.w, r.h), (6, 4));
    assert_gray(&r);
}

#[test]
fn dng_default_crop_linearization_and_packed_12_bit() {
    let (w, h) = (6, 4);
    // 12-bit packed samples through a table that doubles each value.
    let half: Vec<u16> = mosaic(w, h).iter().map(|v| v / 2).collect();
    let mut packed = vec![];
    for p in half.chunks(2) {
        packed.extend([(p[0] >> 4) as u8, (((p[0] & 15) << 4) | (p[1] >> 8)) as u8, p[1] as u8]);
    }
    let mut f = bayer_dng(w, h, vec![packed], 1, None, vec![(50712, V::S((0..4096u16).map(|v| v * 2).collect())), (50719, V::L(vec![1, 1])), (50720, V::L(vec![4, 2]))]);
    // BitsPerSample 16 -> 12: the entry value is the 2 bytes after the tag, type and count.
    let at = f.windows(8).position(|s| s == [2, 1, 3, 0, 1, 0, 0, 0]).unwrap() + 8;
    f[at] = 12;
    let r = decode(&f).unwrap();
    assert_eq!((r.w, r.h), (4, 2));
    assert_gray(&r);
}

#[test]
fn dng_lossless_jpeg_tiles_round_trip() {
    let (w, h) = (8, 4);
    let src: Vec<u16> = (0..w * h).map(|i| ((i * 977 + 31) % 4000) as u16 + 50).collect();
    // Two 4x4 tiles, each a 2-component frame 2 px wide.
    let tile = |tx: usize| (0..16).map(|i| src[(i / 4) * w + tx * 4 + i % 4]).collect::<Vec<_>>();
    let f = bayer_dng(w, h, vec![lj92(&tile(0), 2, 4, 2, 12), lj92(&tile(1), 2, 4, 2, 12)], 7, Some((4, 4)), vec![]);
    let t = Tiff { b: &f, le: true };
    let all = ifds(&t, t.u32(4).unwrap() as usize).unwrap();
    assert_eq!(samples(&t, &all[0], w, h, 1).unwrap(), src);
    let flat = mosaic(w, h);
    let flat_tile = |tx: usize| (0..16).map(|i| flat[(i / 4) * w + tx * 4 + i % 4]).collect::<Vec<_>>();
    let f = bayer_dng(w, h, vec![lj92(&flat_tile(0), 2, 4, 2, 12), lj92(&flat_tile(1), 2, 4, 2, 12)], 7, Some((4, 4)), vec![]);
    assert_gray(&decode(&f).unwrap());
}

#[test]
fn linear_raw_with_orientation() {
    // Red then blue, rotated 90 degrees clockwise: red on top.
    let px: Vec<u8> = [65535u16, 0, 0, 0, 0, 65535].iter().flat_map(|v| v.to_le_bytes()).collect();
    let e = vec![
        (256, V::L(vec![2])),
        (257, V::L(vec![1])),
        (258, V::S(vec![16, 16, 16])),
        (262, V::S(vec![34892])),
        (274, V::S(vec![6])),
        (277, V::S(vec![3])),
        (278, V::L(vec![1])),
        (50706, V::B(vec![1, 4, 0, 0])),
    ];
    let r = decode(&tiff(&[px], e, (273, 279))).unwrap();
    assert_eq!((r.w, r.h), (1, 2));
    assert_eq!(r.rgb, vec![65535, 0, 0, 0, 0, 65535]);
}

#[test]
fn cr2_slices_and_errors() {
    // One 2-component frame 3 px wide, 2 rows: slices of 4 and 2 columns.
    let data: Vec<u16> = (0..12).map(|i| 500 + i * 300).collect();
    let f = tiff(&[lj92(&data, 3, 2, 2, 14)], vec![(259, V::S(vec![6])), (50752, V::S(vec![1, 4, 2]))], (273, 279));
    let r = decode(&f).unwrap();
    assert_eq!((r.w, r.h), (6, 2));
    assert!(decode(b"GIF89a").is_err());
    let mut bad = bayer_dng(4, 2, vec![vec![0; 16]], 1, None, vec![]);
    bad.truncate(40);
    assert!(decode(&bad).is_err());
    assert!(decode(&bayer_dng(4, 2, vec![vec![0; 16]], 34713, None, vec![])).err().unwrap().contains("compression 34713"));
}

#[test]
fn crafted_sizes_return_errors_not_panics() {
    // Tiles of 65536 x 65536 overflow the tile buffer size on wasm32.
    assert!(decode(&bayer_dng(4, 2, vec![vec![0; 16]], 1, Some((65536, 65536)), vec![])).is_err());
    // A one-slice CR2 tag whose last width exceeds the frame: the slice fills the frame width.
    let data: Vec<u16> = (0..12).map(|i| 500 + i * 300).collect();
    let r = decode(&tiff(&[lj92(&data, 3, 2, 2, 14)], vec![(259, V::S(vec![6])), (50752, V::S(vec![0, 0, 99]))], (273, 279))).unwrap();
    assert_eq!((r.w, r.h), (6, 2));
    // A point transform at or above the precision.
    let mut j = lj92(&data, 3, 2, 2, 14);
    let sos = j.windows(2).position(|s| s == [0xFF, 0xDA]).unwrap();
    j[sos + 2 + 2 + 1 + 2 * 2 + 2] = 15;
    assert!(ljpeg(&j).is_err());
}

#[test]
fn preview_and_develop() {
    let (w, h) = (6, 4);
    let bytes: Vec<u8> = mosaic(w, h).iter().flat_map(|v| v.to_le_bytes()).collect();
    let r = decode(&bayer_dng(w, h, vec![bytes], 1, None, vec![])).unwrap();
    let p = preview(&r, "{}", 3, 2).unwrap();
    assert_eq!(p.len(), 3 * 2 * 4);
    assert!((i32::from(p[0]) - 188).abs() <= 2);
    let warm = preview(&r, r#"{"temperature":50}"#, 3, 2).unwrap();
    assert!(warm[0] > warm[2]);
    let d = develop(&r, r#"{"exposure":1}"#).unwrap();
    assert_eq!((d.width(), d.height(), d.depth()), (6, 4, 16));
    assert!(develop(&r, "nope").is_err());
}
