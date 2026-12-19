use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn walk_dir(dir: &Path, base: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_dir() {
            walk_dir(&p, base, out);
        } else if p.is_file() {
            if let Ok(rel) = p.strip_prefix(base) {
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                out.push((rel_str, p));
            }
        }
    }
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let kit_dir = manifest_dir.join("..").join("kit");
    let mut files = Vec::new();
    if kit_dir.is_dir() {
        walk_dir(&kit_dir, &kit_dir, &mut files);
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let mut code = String::from("pub static EMBEDDED_KIT: &[(&str, &[u8])] = &[\n");
    for (rel, full) in &files {
        let full_escaped = full.canonicalize().unwrap_or_else(|_| full.clone());
        let path_str = full_escaped.to_string_lossy().replace('\\', "\\\\");
        let rel_esc = rel.replace('\\', "\\\\").replace('"', "\\\"");
        code.push_str(&format!(
            "    (\"{}\", include_bytes!(\"{}\")),\n",
            rel_esc, path_str
        ));
    }
    code.push_str("];\n");
    fs::write(out_dir.join("embedded_kit.rs"), code).unwrap();
    println!("cargo:rerun-if-changed=../kit");

    tauri_build::build();
}
