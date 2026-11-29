use super::*;

// The code lengths and codes of a real DC-GH6 file (tag 0x40), index = difference category.
const GH6: [(u32, u32); 17] = [(10, 0x3FE), (11, 0x7FE), (8, 0xFE), (9, 0x1FE), (7, 0x7E), (4, 0xE), (4, 0xC), (3, 4), (3, 2), (2, 0), (3, 3), (3, 5), (4, 0xD), (5, 0x1E), (6, 0x3E), (12, 0xFFE), (12, 0xFFF)];

fn params_for(tiles: Vec<Tile>, initial: [u32; 4]) -> Params {
    let mut huff = [0; 17];
    for (i, (len, code)) in GH6.iter().enumerate() {
        huff[i] = len << 16 | code;
    }
    Params { tag3b: 0xFFFF, initial, huff, tiles, ..Params::default() }
}

// Stream bits (first bit first) stored from each byte's lowest bit.
fn pack(bits: &[bool]) -> Vec<u8> {
    let mut out = vec![0u8; bits.len().div_ceil(8)];
    for (k, b) in bits.iter().enumerate() {
        out[k >> 3] |= u8::from(*b) << (k & 7);
    }
    out
}

// One tile of `img` (`w` x `h`, row order): per row pair the quads left to right, each coded column by column as
// JPEG-style differences from the same position of the quad to the left (the first quad: of the row pair above).
fn encode(img: &[u16], w: usize, h: usize, initial: [u32; 4]) -> Vec<bool> {
    let mut bits = vec![];
    let mut put = |v: u32, n: u32| (0..n).rev().for_each(|k| bits.push(v >> k & 1 == 1));
    let mut line = initial.map(i64::from);
    for row in 0..h / 2 {
        let mut cur = line;
        for q in 0..w / 2 {
            let at = |r: usize, c: usize| i64::from(img[(2 * row + r) * w + 2 * q + c]);
            let quad = [at(0, 0), at(0, 1), at(1, 0), at(1, 1)];
            for ch in [0, 2, 1, 3] {
                let d = quad[ch] - cur[ch];
                let s = 64 - d.unsigned_abs().leading_zeros();
                let (len, code) = GH6[s as usize];
                put(code, len);
                if s > 0 {
                    put(if d < 0 { (d + (1 << s) - 1) as u32 } else { d as u32 }, s);
                }
            }
            cur = quad;
            if q == 0 {
                line = quad;
            }
        }
    }
    bits
}

#[test]
fn format8_round_trip_over_two_tiles() {
    // Two tiles side by side, 6 and 4 columns wide, 4 rows, with large jumps and a zero difference.
    let (w, h) = (10, 4);
    let img: Vec<u16> = (0..w * h).map(|i| ((i * 7919) % 65000 + if i % 5 == 0 { 30000 } else { 0 }) as u16 % 65535).collect();
    let tile_img = |l: usize, tw: usize| -> Vec<u16> { (0..h).flat_map(|y| img[y * w + l..y * w + l + tw].to_vec()).collect() };
    let initial = [100, 200, 300, 400];
    let (a, b) = (encode(&tile_img(0, 6), 6, h, initial), encode(&tile_img(6, 4), 4, h, initial));
    let mut file = vec![0xAAu8; 3];
    let (oa, ob) = (file.len(), file.len() + pack(&a).len());
    file.extend(pack(&a));
    file.extend(pack(&b));
    let tiles = vec![
        Tile { off: oa, left: 0, top: 0, w: 6, h, bits: a.len() },
        Tile { off: ob, left: 6, top: 0, w: 4, h, bits: b.len() },
    ];
    let p = params_for(tiles, initial);
    assert_eq!(decode(&file, w, h, &p).unwrap(), img);
    // A tile that ends early or lies outside the sensor errs.
    let mut cut = p.clone();
    cut.tiles[1].bits = 20;
    assert!(decode(&file, w, h, &cut).is_err());
    let mut out = p.clone();
    out.tiles[1].left = 7;
    assert!(decode(&file, w, h, &out).is_err());
    // An offset whose sum with the width wraps (as on wasm32) errs too.
    out.tiles[1].left = usize::MAX;
    assert!(decode(&file, w, h, &out).is_err());
    out.tiles[1].left = 6;
    out.tiles[1].top = usize::MAX;
    assert!(decode(&file, w, h, &out).is_err());
}

#[test]
fn gamma_curve_rounds_shifts_and_clamps() {
    let mut p = params_for(vec![], [0; 4]);
    assert!((0..0x10000).all(|i| gamma_curve(&p, i) == i));
    // Segment 5 (all breakpoints 0): shift right by 2 with rounding, or left by 2, then the 0x3B limit.
    p.tag39[5] = 2;
    assert_eq!(gamma_curve(&p, 10), 3);
    p.tag39[5] = 0x12;
    assert_eq!(gamma_curve(&p, 10), 40);
    p.tag3b = 30;
    assert_eq!(gamma_curve(&p, 10), 30);
}

#[test]
fn params_read_the_tag_layout() {
    let le16 = |v: u32| (v as u16).to_le_bytes().to_vec();
    let le32 = |v: u32| v.to_le_bytes().to_vec();
    let list32 = |v: &[u32]| [le16(v.len() as u32), v.iter().flat_map(|x| le32(*x)).collect()].concat();
    let list16 = |v: &[u32]| [le16(v.len() as u32), v.iter().flat_map(|x| le16(*x)).collect()].concat();
    let blob = |tag: u16| -> Option<Vec<u8>> {
        Some(match tag {
            0x39 => list32(&[1, 2, 3, 4, 5, 6]),
            0x3A => [le16(6), (0..6u32).flat_map(|i| [le16(99), le16(10 * i)].concat()).collect()].concat(),
            0x40 => [le16(17), GH6.iter().flat_map(|(l, c)| [le16(*l), le16(*c)].concat()).collect()].concat(),
            0x44 => list32(&[1000, 2000]),
            0x45 => list32(&[0, 6]),
            0x46 => list32(&[80, 64]),
            0x47 => list16(&[6, 4]),
            0x48 => list16(&[4, 4]),
            _ => return None,
        })
    };
    let short = |tag: u16| match tag {
        0x3B => Some(4095),
        0x3C => Some(7),
        0x42 => Some(2),
        0x43 => Some(1),
        _ => None,
    };
    let p = params(&blob, &short, true).unwrap();
    assert_eq!((p.tag39, p.tag3a, p.tag3b, p.initial), ([1, 2, 3, 4, 5, 6], [0, 10, 20, 30, 40, 50], 4095, [7, 0, 0, 0]));
    assert_eq!(p.huff[9], 2 << 16);
    assert_eq!(p.tiles[1], Tile { off: 2000, left: 6, top: 0, w: 4, h: 4, bits: 64 });
    // Tiles in two rows: the second row starts below the first.
    let short2 = |tag: u16| if tag == 0x42 { Some(1) } else if tag == 0x43 { Some(2) } else { short(tag) };
    assert_eq!(params(&blob, &short2, true).unwrap().tiles[1].top, 4);
}
