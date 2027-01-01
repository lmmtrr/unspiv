#![no_main]

libfuzzer_sys::fuzz_target!(|data: &[u8]| unspiv_fuzz::unreal_iostore(data));
