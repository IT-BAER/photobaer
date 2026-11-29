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

// An IFD whose first byte sits at `at` (the position its offsets count from): (tag, type, count, value bytes).
fn ifd_at(at: usize, le: bool, entries: &[(u16, u16, u32, Vec<u8>)]) -> Vec<u8> {
    let (u16b, u32b) = (|v: u16| if le { v.to_le_bytes() } else { v.to_be_bytes() }, |v: u32| if le { v.to_le_bytes() } else { v.to_be_bytes() });
    let tail_at = at + 2 + entries.len() * 12 + 4;
    let (mut out, mut tail) = (u16b(entries.len() as u16).to_vec(), Vec::<u8>::new());
    for (tag, typ, count, v) in entries {
        out.extend(u16b(*tag));
        out.extend(u16b(*typ));
        out.extend(u32b(*count));
        if v.len() <= 4 {
            out.extend(v.iter().copied().chain(std::iter::repeat(0)).take(4));
        } else {
            out.extend(u32b((tail_at + tail.len()) as u32));
            tail.extend(v);
        }
    }
    out.extend([0; 4]);
    out.extend(tail);
    out
}

fn shorts(v: &[u16], le: bool) -> Vec<u8> {
    v.iter().flat_map(|x| if le { x.to_le_bytes() } else { x.to_be_bytes() }).collect()
}

// A TIFF with Make and Model in IFD0 and an EXIF IFD (the first blob, at offset 8) holding MakerNote `mn` at offset 26.
fn with_makernote(make: &str, model: &str, mn: Vec<u8>) -> Vec<u8> {
    let exif = ifd_at(8, true, &[(37500, 7, mn.len() as u32, mn)]);
    let e = vec![(271, V::B(format!("{make}\0").into_bytes())), (272, V::B(format!("{model}\0").into_bytes()))];
    tiff(&[exif], e, (34665, 0xFFF0))
}

fn camera_of(f: &[u8]) -> Camera {
    let t = Tiff { b: f, le: true };
    camera(&t, &ifds(&t, t.u32(4).unwrap() as usize).unwrap())
}

fn assert_wb(c: &Camera, want: [f64; 3]) {
    let wb = c.wb.expect("as-shot white balance");
    assert!(wb.iter().zip(want).all(|(a, b)| (a - b).abs() < 1e-3), "{wb:?} vs {want:?}");
}

#[test]
fn color_matrix_lookup_by_make_and_model() {
    let d750 = crate::raw_color::adobe_coeff("NIKON CORPORATION", "NIKON D750").unwrap();
    assert_eq!(d750, [0.9020, -0.2890, -0.0715, -0.4535, 1.2436, 0.2348, -0.0934, 0.1919, 0.7086]);
    // EXIF pads with spaces; the model may repeat the make.
    assert_eq!(crate::raw_color::adobe_coeff("PENTAX Corporation ", "PENTAX K10D        ").unwrap()[0], 0.9566);
    assert_eq!(crate::raw_color::adobe_coeff("OLYMPUS IMAGING CORP.  ", "E-M5            ").unwrap()[0], 0.8380);
    assert_eq!(crate::raw_color::adobe_coeff("Fujifilm", "X-T1").unwrap()[0], 0.8458);
    // Exact model match: the EOS R entry must not answer for the R5.
    assert_ne!(crate::raw_color::adobe_coeff("Canon", "Canon EOS R5"), crate::raw_color::adobe_coeff("Canon", "Canon EOS R"));
    assert!(crate::raw_color::adobe_coeff("NIKON CORPORATION", "NIKON D9999").is_none());
    assert!(crate::raw_color::adobe_coeff("Acme", "D750").is_none());
}

#[test]
fn color_applies_table_matrix_and_as_shot_white_balance() {
    let id = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    let mut d = Develop { wb: [1.5, 1.0, 1.2], m: id, gain: 1.0 };
    color(&mut d, &Camera { make: "Acme".into(), model: "X".into(), wb: None });
    assert_eq!((d.wb, d.m), ([1.5, 1.0, 1.2], id), "an unknown camera keeps the gray-world develop");
    color(&mut d, &Camera { make: "NIKON CORPORATION".into(), model: "NIKON D750".into(), wb: Some([2.0, 1.0, 1.25]) });
    assert_eq!(d.wb, [2.0, 1.0, 1.25]);
    // Rows sum to 1 (white stays white) and the matrix is the inverse of the normalized camera-from-sRGB matrix.
    let cm = m3(&crate::raw_color::adobe_coeff("Nikon", "D750").unwrap()).unwrap();
    let cam = mul(&cm, &XYZ_FROM_SRGB).map(|r| r.map(|v| v / r.iter().sum::<f64>()));
    let back = mul(&cam, &d.m);
    for i in 0..3 {
        assert!((d.m[i].iter().sum::<f64>() - 1.0).abs() < 1e-9);
        for j in 0..3 {
            assert!((back[i][j] - id[i][j]).abs() < 1e-9);
        }
    }
    // White balance multipliers come out with the smallest at 1; non-positive ones are ignored.
    color(&mut d, &Camera { wb: Some([1.0, 0.5, 0.8]), ..Camera::default() });
    assert_eq!(d.wb, [2.0, 1.0, 1.6]);
    color(&mut d, &Camera { wb: Some([0.0, 1.0, 1.0]), ..Camera::default() });
    assert_eq!(d.wb, [2.0, 1.0, 1.6]);
}

#[test]
fn as_shot_white_balance_from_maker_notes() {
    // Nikon: WB_RBLevels (0x0C), rationals in a big-endian maker note with its own TIFF header.
    let rat = |v: &[(u32, u32)]| v.iter().flat_map(|(a, b)| [a.to_be_bytes(), b.to_be_bytes()].concat()).collect::<Vec<u8>>();
    let mut mn = b"Nikon\0\x02\x10\0\0MM\0\x2a\0\0\0\x08".to_vec();
    mn.extend(ifd_at(8, false, &[(0x0C, 5, 4, rat(&[(278, 128), (149, 128), (1, 1), (1, 1)]))]));
    let c = camera_of(&with_makernote("NIKON CORPORATION", "NIKON D3200", mn));
    assert_eq!((c.make.as_str(), c.model.as_str()), ("NIKON CORPORATION", "NIKON D3200"));
    assert_wb(&c, [2.171875, 1.0, 1.1640625]);
    // Nikon ColorBalance0100 (0x97): R, B, G, G at byte 72.
    let mut cb = b"0100".to_vec();
    cb.resize(72, 0);
    cb.extend(shorts(&[744, 368, 256, 256], false));
    let mut mn = b"Nikon\0\x02\0\0\0MM\0\x2a\0\0\0\x08".to_vec();
    mn.extend(ifd_at(8, false, &[(0x97, 7, cb.len() as u32, cb)]));
    assert_wb(&camera_of(&with_makernote("NIKON CORPORATION", "NIKON D100 ", mn)), [2.90625, 1.0, 1.4375]);
    // Pentax "AOC" note (file offsets): WB_RGGBLevels (0x201).
    let mut mn = b"AOC\0MM".to_vec();
    mn.extend(ifd_at(26 + 6, false, &[(0x201, 3, 4, shorts(&[13760, 8192, 8192, 9440], false))]));
    assert_wb(&camera_of(&with_makernote("PENTAX Corporation ", "PENTAX K10D", mn)), [1.6796875, 1.0, 1.15234375]);
    // Olympus: ImageProcessing sub-IFD (0x2040), WB_RBLevels (0x100) over 256; offsets from the note start.
    let mut mn = b"OLYMPUS\0II\x03\0".to_vec();
    let sub_at = 12 + 2 + 12 + 4;
    mn.extend(ifd_at(12, true, &[(0x2040, 13, 1, (sub_at as u32).to_le_bytes().to_vec())]));
    mn.extend(ifd_at(sub_at, true, &[(0x100, 3, 4, shorts(&[516, 480, 256, 256], true))]));
    assert_wb(&camera_of(&with_makernote("OLYMPUS IMAGING CORP.", "E-M5", mn)), [2.015625, 1.0, 1.875]);
    // Older Olympus note ("OLYMP", file offsets) with the sub-IFD as undefined bytes.
    let mut mn = b"OLYMP\0\x02\0".to_vec();
    let sub = ifd_at(26 + 8 + 2 + 12 + 4, true, &[(0x100, 3, 2, shorts(&[432, 286], true))]);
    mn.extend(ifd_at(26 + 8, true, &[(0x2040, 7, sub.len() as u32, sub)]));
    assert_wb(&camera_of(&with_makernote("OLYMPUS CORPORATION", "E-1", mn)), [1.6875, 1.0, 1.1171875]);
    // Canon CR2: a bare maker note IFD (file offsets); ColorData (0x4001) of 582 values has WB_RGGBLevelsAsShot at 25.
    let mut cd = vec![0u16; 582];
    cd[25..29].copy_from_slice(&[2048, 1024, 1024, 1536]);
    let mn = ifd_at(26, true, &[(0x4001, 3, 582, shorts(&cd, true))]);
    assert_wb(&camera_of(&with_makernote("Canon", "Canon EOS 20D", mn)), [2.0, 1.0, 1.5]);
    // No maker note: no as-shot white balance.
    assert!(camera_of(&with_makernote("Acme", "One", b"ACME\0\0".to_vec())).wb.is_none());
}

#[test]
fn as_shot_white_balance_from_ifd0_and_sony_sr2() {
    // Panasonic RW2: WBRedLevel, WBGreenLevel, WBBlueLevel in IFD0.
    let e = vec![(271, V::B(b"Panasonic\0".to_vec())), (272, V::B(b"DMC-GH4\0".to_vec())), (0x24, V::S(vec![643])), (0x25, V::S(vec![256])), (0x26, V::S(vec![470]))];
    let c = camera_of(&tiff(&[vec![0; 4]], e, (273, 279)));
    assert_eq!(c.model, "DMC-GH4");
    assert_wb(&c, [643.0 / 256.0, 1.0, 470.0 / 256.0]);
    // Sony: the SR2 sub-IFD is encrypted with the key from SR2Private; a known block of a real ILCE-7 file.
    let mut block: Vec<u8> = [0x85c2d4a5u32, 0x4ac47cbc, 0x34ae914e, 0x25d81477].iter().flat_map(|v| v.to_be_bytes()).collect();
    sony_decrypt(&mut block, 0x44332211);
    assert_eq!(block, [0xd1, 0x00, 0x10, 0x73, 0x03, 0x00, 0x04, 0x00, 0x00, 0x00, 0xbe, 0xc0, 0x00, 0x00, 0x11, 0x73]);
    // SR2Private IFD at 8 points at an encrypted IFD holding WB_RGGBLevels (0x7313) at file offsets.
    let enc_at = 8 + 2 + 3 * 12 + 4;
    let mut enc = ifd_at(enc_at, true, &[(0x7313, 3, 4, shorts(&[2576, 1024, 1024, 1340], true))]);
    enc.resize(enc.len().next_multiple_of(4), 0);
    let len = enc.len() as u32;
    sony_decrypt(&mut enc, 0x1234_5678);
    let mut blob = ifd_at(8, true, &[(0x7200, 4, 1, (enc_at as u32).to_le_bytes().to_vec()), (0x7201, 4, 1, len.to_le_bytes().to_vec()), (0x7221, 7, 4, 0x1234_5678u32.to_le_bytes().to_vec())]);
    blob.extend(enc);
    let e = vec![(271, V::B(b"SONY\0".to_vec())), (272, V::B(b"ILCE-7\0".to_vec()))];
    assert_wb(&camera_of(&tiff(&[blob], e, (0xC634, 0xFFF0))), [2576.0 / 1024.0, 1.0, 1340.0 / 1024.0]);
}

#[test]
fn tiff_raw_develops_with_the_camera_matrix() {
    // A 16-bit RGGB raw, red-tinted on the left half and blue-tinted on the right, with a black first
    // column and one white sample for the levels.
    let (w, h) = (12, 6);
    let px: Vec<u16> = (0..w * h)
        .map(|i| {
            let (x, y) = (i % w, i / w);
            let c = [[0, 1], [1, 2]][y % 2][x % 2];
            match (x, y) {
                (0, _) => 100,
                (1, 0) => 4100,
                _ => [[2200, 1800, 1500], [1500, 1800, 2200]][usize::from(x >= w / 2)][c],
            }
        })
        .collect();
    let raw = |model: &str| {
        let e = vec![
            (256, V::L(vec![w as u32])),
            (257, V::L(vec![h as u32])),
            (258, V::S(vec![16])),
            (259, V::S(vec![1])),
            (262, V::S(vec![32803])),
            (271, V::B(b"NIKON CORPORATION\0".to_vec())),
            (272, V::B(format!("{model}\0").into_bytes())),
            (277, V::S(vec![1])),
            (278, V::L(vec![h as u32])),
            (33421, V::S(vec![2, 2])),
            (33422, V::B(vec![0, 1, 1, 2])),
        ];
        decode(&tiff(&[px.iter().flat_map(|v| v.to_le_bytes()).collect()], e, (273, 279))).unwrap().rgb
    };
    let (known, unknown) = (raw("NIKON D750"), raw("NIKON D9999"));
    assert_ne!(known, unknown, "the D750 matrix changes the colors");
    // The Adobe matrices saturate camera RGB: the red half gets redder than with camera RGB as sRGB.
    let red = |rgb: &[u16]| {
        let p = &rgb[(3 * w + 3) * 3..][..3];
        assert!(p.iter().all(|v| *v > 0 && *v < 65535), "{p:?} is clipped");
        i32::from(p[0]) - i32::from(p[2])
    };
    assert!(red(&known) > red(&unknown), "{} vs {}", red(&known), red(&unknown));
}

// The 3x3 same-color mean as first written, for every pixel: the reference the interior fast path must match.
fn render_reference(s: &Sensor, d: &Develop) -> Vec<u16> {
    let (w, h, p) = (s.w, s.h, s.cfa.as_ref().unwrap());
    let lut = encode_lut();
    let m = d.m.map(|r| r.map(|v| v as f32));
    let mut out = vec![0u16; w * h * 3];
    for y in 0..h {
        for x in 0..w {
            let (mut sum, mut cnt, mut cam) = ([0f32; 3], [0f32; 3], [0f32; 3]);
            let own = p.at(y, x);
            let span = |v: usize, len: usize| v.saturating_sub(1)..(v + 2).min(len);
            for yy in span(y, h) {
                for xx in span(x, w) {
                    let c = p.at(yy, xx);
                    if c != own || (yy == y && xx == x) {
                        sum[c] += s.v[yy * w + xx];
                        cnt[c] += 1.0;
                    }
                }
            }
            for c in 0..3 {
                cam[c] = if c == own { s.v[y * w + x] } else if cnt[c] > 0.0 { sum[c] / cnt[c] } else { 0.0 };
            }
            let cam = [0, 1, 2].map(|c| (cam[c] * d.gain * d.wb[c]).clamp(0.0, 1.0));
            for c in 0..3 {
                let l = (m[c][0] * cam[0] + m[c][1] * cam[1] + m[c][2] * cam[2]).clamp(0.0, 1.0);
                out[(y * w + x) * 3 + c] = lut[(l * 65535.0 + 0.5) as usize];
            }
        }
    }
    out
}

#[test]
fn bayer_render_matches_reference() {
    let mut seed = 0x9e37_79b9u32;
    let mut next = || {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        (seed >> 8) as f32 / (1u32 << 24) as f32
    };
    let d = Develop { wb: [2.1, 1.0, 1.6], m: [[1.7, -0.5, -0.2], [-0.3, 1.5, -0.2], [0.0, -0.6, 1.6]], gain: 1.3 };
    // The last pattern has no blue: cfa_of accepts it, and the missing channel must stay 0.
    for p in [[0u8, 1, 1, 2], [2, 1, 1, 0], [1, 0, 2, 1], [1, 2, 0, 1], [0, 1, 1, 0]] {
        for (w, h) in [(1, 1), (2, 3), (3, 2), (7, 5), (64, 33)] {
            let s = Sensor { w, h, spp: 1, v: (0..w * h).map(|_| next()).collect(), cfa: Some(p.into()) };
            assert_eq!(render(&s, &d), render_reference(&s, &d), "{p:?} {w}x{h}");
        }
    }
}

#[test]
fn white_balance_stays_finite() {
    for v in [[1e40, 1.0, 1.0], [f64::INFINITY, 2.0, 1.0], [f64::NAN, 1.0, 1.5], [0.0, 1.0, 2.0], [1e-300, 1.0, 1.0]] {
        let wb = unit_wb(v);
        assert!(wb.iter().all(|w| w.is_finite() && *w >= 1.0 && *w <= 64.0), "{v:?} -> {wb:?}");
    }
    assert_eq!(unit_wb([2.0, 1.0, 1.5]), [2.0, 1.0, 1.5]);
}
