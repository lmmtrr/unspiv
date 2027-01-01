#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    use std::sync::OnceLock;
    use windows_sys::Win32::System::LibraryLoader::{GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW};

    type Disassemble = unsafe extern "system" fn(*const c_void, usize, u32, *const u8, *mut *mut c_void) -> i32;

    fn proc() -> Option<Disassemble> {
        static PROC: OnceLock<Option<Disassemble>> = OnceLock::new();
        *PROC.get_or_init(|| unsafe {
            let name: Vec<u16> = "d3dcompiler_47.dll\0".encode_utf16().collect();
            let module = LoadLibraryExW(name.as_ptr(), std::ptr::null_mut(), LOAD_LIBRARY_SEARCH_SYSTEM32);
            if module.is_null() {
                return None;
            }
            GetProcAddress(module, c"D3DDisassemble".as_ptr().cast()).map(|f| std::mem::transmute::<unsafe extern "system" fn() -> isize, Disassemble>(f))
        })
    }

    pub fn disassemble(code: &[u8]) -> Option<String> {
        if code.is_empty() {
            return None;
        }
        let f = proc()?;
        let mut blob: *mut c_void = std::ptr::null_mut();
        unsafe {
            if f(code.as_ptr().cast(), code.len(), 0, std::ptr::null(), &mut blob) < 0 || blob.is_null() {
                return None;
            }
            let vtable = *(blob as *const *const usize);
            let release: unsafe extern "system" fn(*mut c_void) -> u32 = std::mem::transmute(*vtable.add(2));
            let pointer: unsafe extern "system" fn(*mut c_void) -> *const u8 = std::mem::transmute(*vtable.add(3));
            let size: unsafe extern "system" fn(*mut c_void) -> usize = std::mem::transmute(*vtable.add(4));
            let (p, n) = (pointer(blob), size(blob));
            let text = if p.is_null() { None } else { Some(String::from_utf8_lossy(std::slice::from_raw_parts(p, n)).trim_end_matches('\0').to_string()) };
            release(blob);
            text
        }
    }
}

pub fn install() {
    #[cfg(windows)]
    unityfs::shader::set_dx_disassembler(imp::disassemble);
}
