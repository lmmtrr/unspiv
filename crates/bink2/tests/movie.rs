use std::path::PathBuf;

use bink2::Movie;

const KEY: &str = "1 1 0 1 100 000000000000000 10 10";
const BRIGHTER: &str = "01 1 1 1 1 1 0 1 100 000000000000000 0";
const SAME: &str = "000";

struct Temp(PathBuf);

impl Temp {
    fn new(name: &str, data: &[u8]) -> Temp {
        let path = std::env::temp_dir().join(format!("bink2-{}-{name}.bk2", std::process::id()));
        std::fs::write(&path, data).unwrap();
        Temp(path)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn packed(bits: &str) -> Vec<u8> {
    let bits: Vec<u8> = bits.bytes().filter(|b| *b != b' ').map(|b| b - b'0').collect();
    let mut out: Vec<u8> = bits.chunks(8).map(|c| c.iter().enumerate().map(|(i, b)| b << i).sum()).collect();
    out.resize(out.len().next_multiple_of(4), 0);
    out
}

fn video(bits: &str) -> Vec<u8> {
    let data = packed(bits);
    [&0x2000u32.to_le_bytes()[..], &(8 + data.len() as u32).to_le_bytes(), &data].concat()
}

fn movie(size: (u32, u32), frames: &[(bool, Vec<u8>)]) -> Vec<u8> {
    let count = frames.len() as u32;
    let sound = [1u8, 2, 3, 4];
    let start = 48 + 12 + (count + 1) * 4;
    let mut head = [0u32; 12];
    head[0] = u32::from_le_bytes(*b"KB2n");
    head[2] = count;
    (head[5], head[6], head[7], head[8], head[10]) = (size.0, size.1, 30, 1, 1);
    let mut words = head.to_vec();
    words.extend([4, 0x7000 << 16 | 48000, 0]);
    let mut body = Vec::new();
    for (key, frame) in frames {
        words.push(start + body.len() as u32 | *key as u32);
        body.extend(4u32.to_le_bytes());
        body.extend(sound);
        body.extend(frame);
    }
    words.push(start + body.len() as u32);
    [words.iter().flat_map(|w| w.to_le_bytes()).collect(), body].concat()
}

fn sample() -> Vec<u8> {
    movie((30, 20), &[(true, video(KEY)), (false, video(BRIGHTER)), (false, video(SAME)), (true, video(KEY)), (false, video(BRIGHTER))])
}

#[test]
fn frames_build_on_the_previous_one_in_any_order() {
    let file = Temp::new("order", &sample());
    let mut movie = Movie::open(&file.0).unwrap();
    assert_eq!((movie.width, movie.height, movie.rate, movie.frame_count()), (30, 20, (30, 1), 5));
    for (frame, luma) in [(0, 130), (1, 132), (2, 132), (4, 132), (3, 130), (2, 132), (0, 130), (9, 132)] {
        let planes = movie.show(frame).unwrap();
        assert_eq!(planes.iter().map(|p| (p.width, p.height)).collect::<Vec<_>>(), [(30, 20), (15, 10), (15, 10)]);
        assert!(planes[0].data.iter().all(|v| *v == luma), "frame {frame}: {}", planes[0].data[0]);
        assert!(planes[1..].iter().all(|p| p.data.iter().all(|v| *v == 128)));
    }
}

#[test]
fn sound_is_read_without_the_pictures() {
    let file = Temp::new("sound", &sample());
    let mut movie = Movie::open(&file.0).unwrap();
    assert_eq!((movie.tracks[0].rate, movie.tracks[0].channels), (48000, 2));
    assert_eq!(movie.audio(0).unwrap(), vec![vec![1, 2, 3, 4]; 5]);
}

#[test]
fn damaged_files_are_refused_without_a_crash() {
    let whole = sample();
    let mut seed = 1u32;
    let mut random = || {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        seed >> 16
    };
    for length in (0..whole.len()).step_by(7) {
        let file = Temp::new("cut", &whole[..length]);
        assert!(Movie::open(&file.0).is_err());
    }
    for round in 0..400 {
        let mut data = if round % 2 == 0 { whole.clone() } else { movie((200, 120), &[(true, noise(&mut random)), (false, noise(&mut random))]) };
        if round % 2 == 0 {
            for _ in 0..3 {
                let at = random() as usize % data.len();
                data[at] = random() as u8;
            }
            data[20..28].copy_from_slice(&whole[20..28]);
        }
        let file = Temp::new("noise", &data);
        if let Ok(mut movie) = Movie::open(&file.0) {
            for frame in 0..movie.frame_count() {
                let _ = movie.show(frame);
            }
            let _ = movie.audio(0);
        }
    }
}

fn noise(random: &mut impl FnMut() -> u32) -> Vec<u8> {
    let mut out = [&0x12000u32.to_le_bytes()[..], &2000u32.to_le_bytes()].concat();
    out.extend((0..4000).map(|_| random() as u8));
    out
}
