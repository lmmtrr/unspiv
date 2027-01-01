#![no_main]

libfuzzer_sys::fuzz_target!(|data: &[u8]| unspiv_fuzz::unity_serialized(data));
