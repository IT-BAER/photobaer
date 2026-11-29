use super::*;

// ---- Test-side encoders ----

// `bps`-bit values MSB first; the last byte is padded with zero bits.
pub(super) fn msb(vals: &[u16], bps: u32) -> Vec<u8> {
    let (mut out, mut acc, mut n) = (vec![], 0u64, 0u32);
    for v in vals {
        (acc, n) = ((acc << bps) | u64::from(*v), n + bps);
        while n >= 8 {
            n -= 8;
            out.push((acc >> n) as u8);
        }
    }
    if n > 0 {
        out.push((acc << (8 - n)) as u8);
    }
    out
}

// `fields` of (value, bits) LSB first into a 16-byte packet.
pub(super) fn lsb_packet(fields: &[(u32, u32)]) -> [u8; 16] {
    let (mut v, mut at) = (0u128, 0);
    for (x, bits) in fields {
        v |= u128::from(*x) << at;
        at += bits;
    }
    assert!(at <= 128);
    v.to_le_bytes()
}

// `fields` of (value, bits) from the top bit of a little-endian 128-bit packet down.
pub(super) fn top_packet(fields: &[(u32, u32)]) -> [u8; 16] {
    let (mut v, mut at) = (0u128, 128);
    for (x, bits) in fields {
        at -= bits;
        assert!(*x < 1 << bits);
        v |= u128::from(*x) << at;
    }
    v.to_le_bytes()
}

// The inverse of Panasonic's chunk order: each 0x4000-byte chunk stores its stream bytes 0x2008.. first.
pub(super) fn pana_chunks(stream: &[u8]) -> Vec<u8> {
    let mut s = stream.to_vec();
    s.resize(stream.len().div_ceil(0x4000) * 0x4000, 0);
    let mut out = vec![];
    for c in s.chunks(0x4000) {
        out.extend(&c[PANA_SPLIT..]);
        out.extend(&c[..PANA_SPLIT]);
    }
    out
}

fn image(w: usize, h: usize, base: u16, max: u16) -> Vec<u16> {
    (0..w * h).map(|i| ((base as usize + 7 * (i % w) + 13 * (i / w) + (i * 37) % 11) % (max as usize + 1)) as u16).collect()
}

// ---- dcraw packed layouts ----

#[test]
fn packed_nikon_layout_pads_every_ten_samples() {
    // D100: 10 samples MSB first in 15 bytes, then one zero byte; rows of whole groups.
    let (rw, h) = (20, 3);
    let img = image(rw, h, 100, 4095);
    let data: Vec<u8> = img.chunks(10).flat_map(|g| msb(g, 12).into_iter().chain([0])).collect();
    assert_eq!(data.len(), 16 * 2 * 3);
    assert_eq!(packed(&data, rw, h, 12, 1).unwrap(), img);
    assert!(packed(&data[..data.len() - 2], rw, h, 12, 1).is_err());
}

#[test]
fn packed_little_endian_twelve_bit_pairs() {
    // dcraw load_flags 80 (Sony ARW 12-bit, Nikon): two samples in three bytes, the first in the low bits.
    let (w, h) = (6, 2);
    let img = image(w, h, 3000, 4095);
    let data: Vec<u8> = img.chunks(2).flat_map(|p| [p[0] as u8, (p[0] >> 8) as u8 | (p[1] << 4) as u8, (p[1] >> 4) as u8]).collect();
    assert_eq!(packed(&data, w, h, 12, 80).unwrap(), img);
}

#[test]
fn packed_olympus_layouts() {
    // load_flags 24: one MSB-first stream stored as little-endian 32-bit words.
    let (w, h) = (6, 3);
    let img = image(w, h, 50, 4095);
    let mut s = msb(&img, 12);
    s.resize(s.len().div_ceil(4) * 4, 0);
    let data: Vec<u8> = s.chunks(4).flat_map(|c| [c[3], c[2], c[1], c[0]]).collect();
    assert_eq!(packed(&data, w, h, 12, 24).unwrap(), img);
    // load_flags 81: little-endian 12-bit pairs, a pad byte after every 10 samples.
    let (w, h) = (10, 2);
    let img = image(w, h, 900, 4095);
    let data: Vec<u8> = img
        .chunks(10)
        .flat_map(|g| g.chunks(2).flat_map(|p| [p[0] as u8, (p[0] >> 8) as u8 | (p[1] << 4) as u8, (p[1] >> 4) as u8]).chain([0]).collect::<Vec<_>>())
        .collect();
    assert_eq!(data.len(), 32);
    assert_eq!(packed(&data, w, h, 12, 81).unwrap(), img);
}

#[test]
fn unpacked_reads_sixteen_bit_words_with_a_shift() {
    let img = image(4, 3, 10, 4095);
    let be: Vec<u8> = img.iter().flat_map(|v| (v << 4).to_be_bytes()).collect();
    assert_eq!(unpacked(&be, 4, 3, false, 4).unwrap(), img);
    let le: Vec<u8> = img.iter().flat_map(|v| v.to_le_bytes()).collect();
    assert_eq!(unpacked(&le, 4, 3, true, 0).unwrap(), img);
    assert!(unpacked(&le[..23], 4, 3, true, 0).is_err());
}

// ---- Sony ARW1 ----

// Value -> (code, length) of the ARW1 table: codes in table order, each spanning 2^(15 - length) 15-bit slots.
fn arw1_codes() -> Vec<(u32, u32)> {
    let mut m = vec![(0, 0); 18];
    let mut k = 0u32;
    for t in SONY_ARW1 {
        let (len, v) = (u32::from(t >> 8), usize::from(t & 0xFF));
        m[v] = (k >> (15 - len), len);
        k += 32768 >> len;
    }
    assert_eq!(k, 32768);
    m
}

// Column-major from the right; per column the even rows, then the odd rows; one running sum.
pub(super) fn arw1_encode(img: &[u16], w: usize, h: usize, extra: usize) -> Vec<u8> {
    let codes = arw1_codes();
    let (mut bits, mut sum) = (vec![], 0i32);
    for col in (0..w).rev() {
        for row in (0..h + extra).step_by(2).chain((1..h + extra).step_by(2)) {
            let v = if row < h { i32::from(img[row * w + col]) } else { sum };
            let d = v - sum;
            let s = 32 - d.unsigned_abs().leading_zeros();
            let (code, len) = codes[s as usize];
            bits.push((code, len));
            if s > 0 {
                bits.push((if d < 0 { (d + (1 << s) - 1) as u32 } else { d as u32 }, s));
            }
            sum = v;
        }
    }
    let (mut out, mut acc, mut n) = (vec![], 0u64, 0u32);
    for (v, len) in bits {
        (acc, n) = ((acc << len) | u64::from(v), n + len);
        while n >= 8 {
            n -= 8;
            out.push((acc >> n) as u8);
        }
    }
    if n > 0 {
        out.push((acc << (8 - n)) as u8);
    }
    out
}

#[test]
fn sony_arw1_round_trip() {
    let (w, h) = (7, 6);
    let img = image(w, h, 200, 4095);
    assert_eq!(sony_arw1(&arw1_encode(&img, w, h, 0), w, h, 0).unwrap(), img);
    // The generic ARW1 stream carries 8 rows more than the image.
    assert_eq!(sony_arw1(&arw1_encode(&img, w, h, 8), w, h, 8).unwrap(), img);
    let data = arw1_encode(&img, w, h, 0);
    assert!(sony_arw1(&data[..data.len() / 2], w, h, 0).is_err());
}

// ---- Panasonic raw formats 5 to 7 ----

#[test]
fn panasonic_v5_round_trip_across_chunks() {
    for (bps, ppp) in [(12u32, 10usize), (14, 9)] {
        let (w, h) = (ppp * 11, 110);
        let img = image(w, h, 300, ((1u32 << bps) - 1) as u16);
        let stream: Vec<u8> = img.chunks(ppp).flat_map(|p| lsb_packet(&p.iter().map(|v| (u32::from(*v), bps)).collect::<Vec<_>>())).collect();
        assert!(stream.len() > 0x4000);
        let data = pana_chunks(&stream);
        assert_eq!(panasonic_v5(&data, w, h, bps).unwrap(), img, "{bps}-bit");
        assert!(panasonic_v5(&data[..stream.len() / 2], w, h, bps).is_err());
    }
    assert!(panasonic_v5(&[0; 64], 10, 2, 16).is_err());
}

#[test]
fn panasonic_v7_round_trip_with_padded_rows() {
    for (bps, ppp) in [(12u32, 10usize), (14, 9)] {
        // A row of 2.5 blocks stores two whole blocks; the rest of the row stays 0.
        let (w, h) = (ppp * 2 + ppp / 2, 3);
        let img = image(w, h, 700, ((1u32 << bps) - 1) as u16);
        let data: Vec<u8> = img.chunks(w).flat_map(|r| r[..ppp * 2].chunks(ppp).flat_map(|p| lsb_packet(&p.iter().map(|v| (u32::from(*v), bps)).collect::<Vec<_>>())).collect::<Vec<_>>()).collect();
        let got = panasonic_v7(&data, w, h, bps).unwrap();
        for (i, (g, v)) in got.iter().zip(&img).enumerate() {
            assert_eq!(*g, if i % w < ppp * 2 { *v } else { 0 }, "{bps}-bit sample {i}");
        }
        assert!(panasonic_v7(&data[..data.len() - 1], w, h, bps).is_err());
    }
}

// Format 6 block: two absolute samples, then per three samples a 2-bit base and three deltas.
fn v6_block(px: &[u16], bps: u32) -> [u8; 16] {
    let (dbits, pb0) = if bps == 12 { (8u32, 0x80i64) } else { (10, 0x200) };
    let mut f = vec![(u32::from(px[0]) + 15, bps), (u32::from(px[1]) + 15, bps)];
    let mut prev = [i64::from(px[0]) + 15, i64::from(px[1]) + 15];
    for g in (2..px.len()).step_by(3) {
        let e: Vec<i64> = px[g..g + 3].iter().map(|v| i64::from(*v) + 15).collect();
        let mut p = prev;
        let delta: Option<Vec<u32>> = (0..3)
            .map(|k| {
                let (c, val) = ((g + k) & 1, e[k] - p[(g + k) & 1] + pb0);
                let ok = p[c] > pb0 && (0..1 << dbits).contains(&val);
                p[c] = e[k];
                ok.then_some(val as u32)
            })
            .collect();
        match delta {
            Some(d) => {
                f.push((0, 2));
                f.extend(d.iter().map(|v| (*v, dbits)));
            }
            None => {
                // Base 3 (factor 16) stores absolute values.
                assert!(e.iter().all(|v| v % 16 == 0 && v / 16 < 1 << dbits), "block not encodable");
                f.push((3, 2));
                f.extend(e.iter().map(|v| ((v / 16) as u32, dbits)));
            }
        }
        for k in 0..3 {
            prev[(g + k) & 1] = e[k];
        }
    }
    top_packet(&f)
}

#[test]
fn panasonic_v6_round_trip_with_delta_and_absolute_blocks() {
    for (bps, ppp, step) in [(12u32, 14usize, 9u16), (14, 11, 37)] {
        let (w, h) = (ppp * 3, 2);
        let mut img: Vec<u16> = (0..w * h).map(|i| 1000 + step * (i % w) as u16 + (i / w) as u16 * 5).collect();
        // A jump the deltas cannot reach in the last group of a block, as absolute values (v + 15 a multiple of 16).
        img[2 * ppp - 3..2 * ppp].copy_from_slice(&[4065, 33, 1985]);
        let data: Vec<u8> = img.chunks(ppp).flat_map(|b| v6_block(b, bps)).collect();
        assert_eq!(panasonic_v6(&data, w, h, bps).unwrap(), img, "{bps}-bit");
        assert!(panasonic_v6(&data[..data.len() - 16], w, h, bps).is_err());
    }
}

// ---- Allocation bound ----

#[test]
fn a_tiny_buffer_claiming_a_huge_sensor_is_refused_before_allocating() {
    let (d, w, h) = ([0u8; 1024], 4096, 4096);
    let calls: Vec<(&str, Box<dyn Fn() -> Result<Vec<u16>, String>>)> = vec![
        ("nikon", Box::new(move || nikon(&d, w, h, 12, &[0x44, 0x10], true))),
        ("pentax", Box::new(move || pentax(&d, w, h, None, true))),
        ("olympus", Box::new(move || olympus(&d, w, h))),
        ("sony_arw2", Box::new(move || sony_arw2(&d, w, h, None))),
        ("sony_arw1", Box::new(move || sony_arw1(&d, w, h, 8))),
        ("panasonic", Box::new(move || panasonic(&d, w, h))),
        ("panasonic_v5", Box::new(move || panasonic_v5(&d, w, h, 12))),
        ("panasonic_v6", Box::new(move || panasonic_v6(&d, w, h, 14))),
        ("panasonic_v7", Box::new(move || panasonic_v7(&d, w, h, 14))),
        ("packed", Box::new(move || packed(&d, w, h, 12, 1))),
        ("unpacked", Box::new(move || unpacked(&d, w, h, true, 0))),
        ("pana8", Box::new(move || pana8::decode(&d, w, h, &pana8::Params::default()))),
    ];
    for (name, f) in calls {
        PEAK.with(|p| p.set(0));
        assert!(f().is_err(), "{name} accepted a truncated buffer");
        let peak = PEAK.with(|p| p.get());
        assert!(peak <= d.len() * 8, "{name} allocated {peak} samples for {} bytes", d.len());
    }
}
