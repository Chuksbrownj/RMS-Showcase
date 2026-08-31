// build.rs — links required Windows system libraries for static OpenSSL (SQLCipher)
//
// When building a cdylib on Windows with statically-linked OpenSSL (via bundled-sqlcipher),
// the linker needs these Windows libraries explicitly:
//   - user32  → GetProcessWindowStation, GetUserObjectInformationW, MessageBoxW
//   - gdi32   → used by some OpenSSL UI paths
//   - crypt32 → Windows certificate store (used by OpenSSL on Windows)
//   - ws2_32  → Winsock (networking, used by reqwest/tokio)
//   - bcrypt  → Windows crypto primitives (used by ring/openssl)
//
// Without this, the linker emits LNK2019 errors for these symbols.

fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rustc-link-lib=user32");
        println!("cargo:rustc-link-lib=gdi32");
        println!("cargo:rustc-link-lib=crypt32");
        println!("cargo:rustc-link-lib=ws2_32");
        println!("cargo:rustc-link-lib=bcrypt");
        println!("cargo:rustc-link-lib=ntdll");
    }
}
