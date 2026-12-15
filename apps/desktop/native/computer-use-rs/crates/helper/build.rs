fn main() {
    println!("cargo:rerun-if-changed=windows.manifest");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    let dir = std::env::var("CARGO_MANIFEST_DIR").unwrap();
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/DELAYLOAD:mfplat.dll");
        println!("cargo:rustc-link-lib=delayimp");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{dir}/windows.manifest");
    } else {
        let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
        let rc = out.join("manifest.rc");
        std::fs::write(&rc, "1 24 \"windows.manifest\"\n").unwrap();
        let object = out.join("manifest.o");
        let tool = std::env::var("WINDRES").unwrap_or_else(|_| "windres".into());
        assert!(
            std::process::Command::new(tool)
                .arg("-I")
                .arg(dir)
                .arg(rc)
                .args(["-O", "coff", "-o"])
                .arg(&object)
                .status()
                .unwrap()
                .success()
        );
        println!("cargo:rustc-link-arg={}", object.display());
    }
}
