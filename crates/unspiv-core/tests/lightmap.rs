use unspiv_core::env::environment::decode_ldr_lightmap;

fn near(actual: &[f32], expected: [f32; 4]) {
    assert!(actual.iter().zip(expected).all(|(a, e)| (a - e).abs() < e.abs() * 0.01 + 1e-4), "{actual:?} {expected:?}");
}

#[test]
fn plain_maps_keep_their_values_and_ignore_alpha() {
    near(&decode_ldr_lightmap(&[255, 0, 51, 7], 0, false), [1.0, 0.0, 0.2, 1.0]);
}

#[test]
fn double_range_and_multiplier_maps_exceed_one() {
    near(&decode_ldr_lightmap(&[255, 0, 51, 0], 1, false), [4.5948, 0.0, 0.919, 1.0]);
    near(&decode_ldr_lightmap(&[255, 0, 51, 255], 2, false), [34.493, 0.0, 6.899, 1.0]);
    near(&decode_ldr_lightmap(&[255, 0, 51, 0], 2, false), [0.0, 0.0, 0.0, 1.0]);
}

#[test]
fn srgb_maps_are_linearised() {
    near(&decode_ldr_lightmap(&[188, 255, 0, 255], 0, true), [0.5029, 1.0, 0.0, 1.0]);
}
