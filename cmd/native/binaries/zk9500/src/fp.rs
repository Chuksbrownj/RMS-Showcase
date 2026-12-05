// fp.rs -- everything related to talking to the ZK9500 via libzkfp.dll.

use libloading::{Library, Symbol};
use std::ffi::c_void;
use std::os::raw::{c_int, c_uint};
use std::{thread, time::Duration};

pub const MAX_TEMPLATE_SIZE: usize = 2048;

type HDevice = *mut c_void;
type HDbCache = *mut c_void;

pub struct FpDevice {
    _lib: Library, // kept alive for as long as the device is open
    h_device: HDevice,
    h_db_cache: HDbCache,
    width: i32,
    height: i32,

    fn_close_device: unsafe extern "C" fn(HDevice) -> c_int,
    fn_terminate: unsafe extern "C" fn() -> c_int,
    fn_acquire_fingerprint: unsafe extern "C" fn(
        HDevice,
        *mut u8,
        c_uint,
        *mut u8,
        *mut c_uint,
    ) -> c_int,
    fn_db_free: unsafe extern "C" fn(HDbCache) -> c_int,
    fn_db_merge: unsafe extern "C" fn(
        HDbCache,
        *const u8,
        *const u8,
        *const u8,
        *mut u8,
        *mut c_uint,
    ) -> c_int,
    fn_db_add: unsafe extern "C" fn(HDbCache, c_uint, *const u8, c_uint) -> c_int,
    fn_db_identify: unsafe extern "C" fn(
        HDbCache,
        *const u8,
        c_uint,
        *mut c_uint,
        *mut c_uint,
    ) -> c_int,
}

impl FpDevice {
    pub fn open() -> Result<Self, String> {
        unsafe {
            let lib = Library::new("libzkfp.dll")
                .map_err(|e| format!("Could not load libzkfp.dll: {e}"))?;

            macro_rules! sym {
                ($name:literal, $ty:ty) => {{
                    let s: Symbol<$ty> = lib
                        .get($name)
                        .map_err(|e| format!("Symbol {} not found: {e}", stringify!($name)))?;
                    *s
                }};
            }

            let fn_init: unsafe extern "C" fn() -> c_int = sym!(b"ZKFPM_Init", _);
            let fn_open_device: unsafe extern "C" fn(c_int) -> HDevice =
                sym!(b"ZKFPM_OpenDevice", _);
            let fn_close_device: unsafe extern "C" fn(HDevice) -> c_int =
                sym!(b"ZKFPM_CloseDevice", _);
            let fn_terminate: unsafe extern "C" fn() -> c_int = sym!(b"ZKFPM_Terminate", _);
            let fn_set_parameters: unsafe extern "C" fn(HDevice, c_int, *const u8, c_uint) -> c_int =
                sym!(b"ZKFPM_SetParameters", _);
            let fn_get_parameters: unsafe extern "C" fn(HDevice, c_int, *mut u8, *mut c_uint) -> c_int =
                sym!(b"ZKFPM_GetParameters", _);
            let fn_acquire_fingerprint: unsafe extern "C" fn(
                HDevice,
                *mut u8,
                c_uint,
                *mut u8,
                *mut c_uint,
            ) -> c_int = sym!(b"ZKFPM_AcquireFingerprint", _);
            let fn_db_init: unsafe extern "C" fn() -> HDbCache = sym!(b"ZKFPM_DBInit", _);
            let fn_db_free: unsafe extern "C" fn(HDbCache) -> c_int = sym!(b"ZKFPM_DBFree", _);
            let fn_db_merge: unsafe extern "C" fn(
                HDbCache,
                *const u8,
                *const u8,
                *const u8,
                *mut u8,
                *mut c_uint,
            ) -> c_int = sym!(b"ZKFPM_DBMerge", _);
            let fn_db_add: unsafe extern "C" fn(HDbCache, c_uint, *const u8, c_uint) -> c_int =
                sym!(b"ZKFPM_DBAdd", _);
            let fn_db_identify: unsafe extern "C" fn(
                HDbCache,
                *const u8,
                c_uint,
                *mut c_uint,
                *mut c_uint,
            ) -> c_int = sym!(b"ZKFPM_DBIdentify", _);

            if fn_init() != 0 {
                return Err("ZKFPM_Init failed".to_string());
            }

            let h_device = fn_open_device(0);
            if h_device.is_null() {
                fn_terminate();
                return Err("ZKFPM_OpenDevice(0) returned NULL".to_string());
            }

            // Matches ZKTeco's own working demo -- FakeFunOn=1.
            let fake_fun_on: i32 = 1;
            fn_set_parameters(
                h_device,
                2002,
                &fake_fun_on as *const i32 as *const u8,
                std::mem::size_of::<i32>() as c_uint,
            );

            let mut width: i32 = 0;
            let mut height: i32 = 0;
            let mut size: c_uint = std::mem::size_of::<i32>() as c_uint;
            fn_get_parameters(h_device, 1, &mut width as *mut i32 as *mut u8, &mut size);
            size = std::mem::size_of::<i32>() as c_uint;
            fn_get_parameters(h_device, 2, &mut height as *mut i32 as *mut u8, &mut size);

            if width <= 0 || height <= 0 {
                fn_close_device(h_device);
                fn_terminate();
                return Err("Got invalid image dimensions from device".to_string());
            }

            let h_db_cache = fn_db_init();
            if h_db_cache.is_null() {
                fn_close_device(h_device);
                fn_terminate();
                return Err("ZKFPM_DBInit failed".to_string());
            }

            Ok(FpDevice {
                _lib: lib,
                h_device,
                h_db_cache,
                width,
                height,
                fn_close_device,
                fn_terminate,
                fn_acquire_fingerprint,
                fn_db_free,
                fn_db_merge,
                fn_db_add,
                fn_db_identify,
            })
        }
    }

    pub fn capture_template(&self, timeout_secs: u64) -> Result<Vec<u8>, String> {
        let img_buf_size = (self.width * self.height) as usize;
        let mut img_buf = vec![0u8; img_buf_size];
        let mut template_buf = vec![0u8; MAX_TEMPLATE_SIZE];

        let attempts = (timeout_secs * 1000) / 200;
        for _ in 0..attempts {
            let mut template_len: c_uint = MAX_TEMPLATE_SIZE as c_uint;
            let ret = unsafe {
                (self.fn_acquire_fingerprint)(
                    self.h_device,
                    img_buf.as_mut_ptr(),
                    img_buf_size as c_uint,
                    template_buf.as_mut_ptr(),
                    &mut template_len,
                )
            };
            if ret == 0 {
                template_buf.truncate(template_len as usize);
                return Ok(template_buf);
            }
            thread::sleep(Duration::from_millis(200));
        }
        Err("Timed out waiting for a fingerprint".to_string())
    }

    pub fn merge_templates(&self, t1: &[u8], t2: &[u8], t3: &[u8]) -> Result<Vec<u8>, String> {
        let mut t1_padded = t1.to_vec();
        t1_padded.resize(MAX_TEMPLATE_SIZE, 0);
        let mut t2_padded = t2.to_vec();
        t2_padded.resize(MAX_TEMPLATE_SIZE, 0);
        let mut t3_padded = t3.to_vec();
        t3_padded.resize(MAX_TEMPLATE_SIZE, 0);

        let mut reg_template = vec![0u8; MAX_TEMPLATE_SIZE];
        let mut reg_len: c_uint = MAX_TEMPLATE_SIZE as c_uint;

        let ret = unsafe {
            (self.fn_db_merge)(
                self.h_db_cache,
                t1_padded.as_ptr(),
                t2_padded.as_ptr(),
                t3_padded.as_ptr(),
                reg_template.as_mut_ptr(),
                &mut reg_len,
            )
        };
        if ret != 0 {
            return Err(format!("ZKFPM_DBMerge failed with code {ret}"));
        }
        reg_template.truncate(reg_len as usize);
        Ok(reg_template)
    }

    pub fn db_add(&self, fid: u32, template: &[u8]) -> Result<(), String> {
        let ret = unsafe {
            (self.fn_db_add)(
                self.h_db_cache,
                fid as c_uint,
                template.as_ptr(),
                template.len() as c_uint,
            )
        };
        if ret != 0 {
            return Err(format!("ZKFPM_DBAdd failed for fid {fid} with code {ret}"));
        }
        Ok(())
    }

    pub fn identify(&self, template: &[u8]) -> Option<(u32, u32)> {
        let mut fid: c_uint = 0;
        let mut score: c_uint = 0;
        let ret = unsafe {
            (self.fn_db_identify)(
                self.h_db_cache,
                template.as_ptr(),
                template.len() as c_uint,
                &mut fid,
                &mut score,
            )
        };
        if ret == 0 {
            Some((fid, score))
        } else {
            None
        }
    }
}

impl Drop for FpDevice {
    fn drop(&mut self) {
        unsafe {
            (self.fn_db_free)(self.h_db_cache);
            (self.fn_close_device)(self.h_device);
            (self.fn_terminate)();
        }
    }
}