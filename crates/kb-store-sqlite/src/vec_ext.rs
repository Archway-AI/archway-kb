//! The only `unsafe` in the workspace: registering the statically linked
//! sqlite-vec extension with SQLite's auto-extension hook, once per process.
#![allow(unsafe_code)]

use std::sync::Once;

static INIT: Once = Once::new();

pub fn register() {
    INIT.call_once(|| {
        type Init = unsafe extern "C" fn(
            *mut rusqlite::ffi::sqlite3,
            *mut *mut std::os::raw::c_char,
            *const rusqlite::ffi::sqlite3_api_routines,
        ) -> std::os::raw::c_int;
        // SAFETY: sqlite3_vec_init has exactly the SQLite extension entry-point
        // signature; sqlite-vec declares it without parameters, so we cast the
        // function pointer to the signature SQLite calls it with.
        unsafe {
            let f: Init = std::mem::transmute(sqlite_vec::sqlite3_vec_init as *const ());
            rusqlite::ffi::sqlite3_auto_extension(Some(f));
        }
    });
}
