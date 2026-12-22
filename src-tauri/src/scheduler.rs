//! When scheduled scans and backups next run. A schedule is
//! { enabled, freq: hours|daily|weekly, everyHours, time: "HH:MM", days: [0-6] (Sun=0) }.

use crate::util::now_ms;
use chrono::{Datelike, Duration, Local, NaiveTime, TimeZone};
use serde_json::{json, Value};

const NAMES: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

fn num(v: &Value) -> Option<f64> {
    v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))
}

fn parse_time(v: &Value) -> (u32, u32) {
    v.as_str()
        .and_then(|s| s.split_once(':'))
        .and_then(|(h, m)| Some((h.parse::<u32>().ok()?.min(23), m.parse::<u32>().ok()?.min(59))))
        .unwrap_or((2, 0))
}

/// Normalise a schedule from the renderer into a safe shape.
pub fn clean(s: &Value) -> Value {
    let freq = s["freq"].as_str().filter(|f| ["hours", "daily", "weekly"].contains(f)).unwrap_or("daily");
    let mut days: Vec<u64> = s["days"].as_array().into_iter().flatten().filter_map(num).filter(|d| (0.0..=6.0).contains(d)).map(|d| d as u64).collect();
    days.sort_unstable();
    days.dedup();
    if freq == "weekly" && days.is_empty() {
        days = vec![1];
    }
    let (h, m) = parse_time(&s["time"]);
    let every = num(&s["everyHours"]).filter(|n| *n != 0.0).unwrap_or(6.0).round().clamp(1.0, 168.0) as u64;
    json!({ "enabled": s["enabled"] == true, "freq": freq, "everyHours": every, "time": format!("{h:02}:{m:02}"), "days": days })
}

/// Next time a schedule fires strictly after `from` (ms), or None if disabled.
pub fn next_run(schedule: &Value, from: u64, last_run: Option<u64>) -> Option<u64> {
    let s = clean(schedule);
    if s["enabled"] != true {
        return None;
    }
    if s["freq"] == "hours" {
        let next = last_run.unwrap_or(from) + s["everyHours"].as_u64()? * 3_600_000;
        return Some(if next > from { next } else { from + 60_000 });
    }
    let (h, m) = parse_time(&s["time"]);
    let start = Local.timestamp_millis_opt(from as i64).single()?;
    let time = NaiveTime::from_hms_opt(h, m, 0)?;
    (0..=8).find_map(|i| {
        let day = start.date_naive() + Duration::days(i);
        let weekday = u64::from(day.weekday().num_days_from_sunday());
        if s["freq"] == "weekly" && !s["days"].as_array()?.iter().any(|d| d.as_u64() == Some(weekday)) {
            return None;
        }
        let at = Local.from_local_datetime(&day.and_time(time)).earliest()?.timestamp_millis();
        (at > from as i64).then_some(at as u64)
    })
}

pub fn next_from_now(schedule: &Value) -> Value {
    json!(next_run(schedule, now_ms(), None))
}

pub fn describe(schedule: &Value) -> String {
    let s = clean(schedule);
    if s["enabled"] != true {
        return "Off".into();
    }
    let time = s["time"].as_str().unwrap_or("");
    match s["freq"].as_str() {
        Some("hours") if s["everyHours"] == 1 => "Every hour".into(),
        Some("hours") => format!("Every {} hours", s["everyHours"]),
        Some("daily") => format!("Every day at {time}"),
        _ => {
            let days: Vec<&str> = s["days"].as_array().into_iter().flatten().filter_map(|d| NAMES.get(d.as_u64()? as usize).copied()).collect();
            format!("{} at {time}", days.join(", "))
        }
    }
}
