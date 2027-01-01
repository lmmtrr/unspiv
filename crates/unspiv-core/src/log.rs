use std::sync::OnceLock;

static SINK: OnceLock<fn(&str)> = OnceLock::new();

macro_rules! applog {
    ($($t:tt)*) => {
        $crate::log::write_line(&format!($($t)*))
    };
}

macro_rules! tracelog {
    ($($t:tt)*) => {
        $crate::log::trace_line(&format!($($t)*))
    };
}

pub fn set_sink(sink: fn(&str)) {
    let _ = SINK.set(sink);
}

pub fn write_line(line: &str) {
    match SINK.get() {
        Some(sink) => sink(line),
        None => eprintln!("{}", line),
    }
}

pub fn trace_line(line: &str) {
    if SINK.get().is_some() {
        eprintln!("{}", line);
    }
}
