use time::format_description::well_known::Rfc3339;
use time::macros::format_description;
use time::{Date, OffsetDateTime, UtcOffset};

/// Contract `IsoDateTime` (`z.iso.datetime({ offset: true })`): RFC 3339 with `Z` or `±hh:mm`.
pub fn parse_iso(s: &str) -> Option<OffsetDateTime> {
    if !s.contains('T') {
        return None;
    }
    OffsetDateTime::parse(s, &Rfc3339).ok()
}

/// Frontmatter dates: a full RFC 3339 instant, or a bare `YYYY-MM-DD` read as midnight UTC.
pub fn normalize_date(s: &str) -> Option<String> {
    let s = s.trim();
    if let Some(t) = parse_iso(s) {
        return Some(format_iso(t));
    }
    let d = Date::parse(s, format_description!("[year]-[month]-[day]")).ok()?;
    Some(format_iso(d.midnight().assume_utc()))
}

pub fn format_iso(t: OffsetDateTime) -> String {
    let t = t.to_offset(UtcOffset::UTC);
    t.format(format_description!(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
    ))
    .expect("formats")
}

pub fn now_iso() -> String {
    format_iso(OffsetDateTime::now_utc())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes() {
        assert_eq!(
            normalize_date("2026-01-02").unwrap(),
            "2026-01-02T00:00:00.000Z"
        );
        assert_eq!(
            normalize_date("2026-01-02T05:00:00+05:00").unwrap(),
            "2026-01-02T00:00:00.000Z"
        );
        assert!(normalize_date("yesterday").is_none());
        assert!(parse_iso("2026-01-02").is_none());
    }
}
