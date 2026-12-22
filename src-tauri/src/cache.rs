//! Saved scans: gzipped compact JSON, readable by both apps.

use crate::tree::{Node, Scan, Stats};
use crate::util::{data_dir, hex, now_ms, resolve};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha1::{Digest, Sha1};
use std::fs;
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::PathBuf;

fn file_for(root: &str, previous: bool) -> PathBuf {
    let key = hex(&Sha1::digest(resolve(root).to_lowercase().as_bytes()));
    let ext = if previous { "prev.json.gz" } else { "json.gz" };
    data_dir().join("scan-cache").join(format!("scan-{}.{ext}", &key[..16]))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Out<'a> {
    format: u32,
    root_path: &'a str,
    saved_at: u64,
    meta: serde_json::Value,
    stats: &'a Stats,
    tree: &'a Node,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct In {
    format: u32,
    root_path: String,
    #[serde(default)]
    saved_at: f64,
    stats: Stats,
    tree: Node,
}

/// Write a scan. `rotate` keeps the old file as the "What changed" baseline.
pub fn save(scan: &Scan, rotate: bool) -> Result<u64, String> {
    let file = file_for(&scan.root_path, false);
    fs::create_dir_all(file.parent().unwrap()).map_err(|e| e.to_string())?;
    let tmp = file.with_extension("tmp");
    let out = Out {
        format: 1,
        root_path: &scan.root_path,
        saved_at: now_ms(),
        meta: json!({}),
        stats: &scan.stats,
        tree: &scan.root,
    };
    let f = fs::File::create(&tmp).map_err(|e| e.to_string())?;
    let mut w = BufWriter::new(GzEncoder::new(BufWriter::new(f), Compression::default()));
    serde_json::to_writer(&mut w, &out).map_err(|e| e.to_string())?;
    let gz = w.into_inner().map_err(|e| e.to_string())?;
    gz.finish().and_then(|mut f| f.flush()).map_err(|e| e.to_string())?;
    if rotate {
        let _ = fs::rename(&file, file_for(&scan.root_path, true));
    }
    let bytes = fs::metadata(&tmp).map(|m| m.len()).unwrap_or(0);
    fs::rename(&tmp, &file).map_err(|e| e.to_string())?;
    Ok(bytes)
}

pub fn load(root: &str, previous: bool) -> Option<Scan> {
    let f = fs::File::open(file_for(root, previous)).ok()?;
    let mut text = String::new();
    GzDecoder::new(BufReader::new(f)).read_to_string(&mut text).ok()?;
    let mut de = serde_json::Deserializer::from_str(&text);
    de.disable_recursion_limit(); // folder trees nest deeper than the default 128
    let data = In::deserialize(&mut de).ok()?;
    if data.format != 1 {
        return None;
    }
    let mut root = data.tree;
    root.name = crate::util::basename(&data.root_path);
    Some(Scan { root_path: data.root_path, root, stats: data.stats, cancelled: false, saved_at: data.saved_at as u64 })
}

pub fn remove(root: &str) {
    for previous in [false, true] {
        let _ = fs::remove_file(file_for(root, previous));
    }
}
