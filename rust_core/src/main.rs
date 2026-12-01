use std::collections::{HashMap, HashSet};
use std::env;
use std::io::{self, Read};

const REDACT_MARKER: &str = "[REDACTED_SECRET]";

fn escape_json_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 16);
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
enum JsonVal {
    Str(String),
    Arr(Vec<JsonVal>),
    Obj(HashMap<String, JsonVal>),
    Bool(bool),
    Num(f64),
    Null,
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            bytes: src.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }

    fn parse_val(&mut self) -> Result<JsonVal, String> {
        self.skip_ws();
        if self.pos >= self.bytes.len() {
            return Err("unexpected EOF".into());
        }
        match self.bytes[self.pos] {
            b'"' => Ok(JsonVal::Str(self.parse_str()?)),
            b'{' => self.parse_obj(),
            b'[' => self.parse_arr(),
            b't' => {
                if self.bytes[self.pos..].starts_with(b"true") {
                    self.pos += 4;
                    Ok(JsonVal::Bool(true))
                } else {
                    Err("invalid literal".into())
                }
            }
            b'f' => {
                if self.bytes[self.pos..].starts_with(b"false") {
                    self.pos += 5;
                    Ok(JsonVal::Bool(false))
                } else {
                    Err("invalid literal".into())
                }
            }
            b'n' => {
                if self.bytes[self.pos..].starts_with(b"null") {
                    self.pos += 4;
                    Ok(JsonVal::Null)
                } else {
                    Err("invalid literal".into())
                }
            }
            b'-' | b'0'..=b'9' => self.parse_num(),
            c => Err(format!("unexpected byte {}", c as char)),
        }
    }

    fn parse_str(&mut self) -> Result<String, String> {
        if self.bytes[self.pos] != b'"' {
            return Err("expected quote".into());
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'"' {
                self.pos += 1;
                return Ok(out);
            }
            if b == b'\\' {
                self.pos += 1;
                if self.pos >= self.bytes.len() {
                    return Err("unterminated escape".into());
                }
                match self.bytes[self.pos] {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'b' => out.push('\x08'),
                    b'f' => out.push('\x0c'),
                    b'u' => {
                        if self.pos + 4 >= self.bytes.len() {
                            return Err("short unicode escape".into());
                        }
                        let hex = std::str::from_utf8(&self.bytes[self.pos + 1..self.pos + 5])
                            .map_err(|_| "invalid utf8 escape")?;
                        let code = u16::from_str_radix(hex, 16).map_err(|_| "invalid hex")?;
                        self.pos += 4;
                        if (0xD800..=0xDBFF).contains(&code)
                            && self.pos + 6 < self.bytes.len()
                            && self.bytes[self.pos + 1] == b'\\'
                            && self.bytes[self.pos + 2] == b'u'
                        {
                            let low_hex = std::str::from_utf8(&self.bytes[self.pos + 3..self.pos + 7])
                                .map_err(|_| "invalid surrogate")?;
                            let low = u16::from_str_radix(low_hex, 16).map_err(|_| "invalid low hex")?;
                            let cp = 0x10000 + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                            if let Some(ch) = char::from_u32(cp) {
                                out.push(ch);
                            }
                            self.pos += 6;
                        } else if let Some(ch) = char::from_u32(code as u32) {
                            out.push(ch);
                        }
                    }
                    other => out.push(other as char),
                }
                self.pos += 1;
            } else {
                let s = std::str::from_utf8(&self.bytes[self.pos..]).map_err(|_| "invalid utf8")?;
                let ch = s.chars().next().ok_or("empty char")?;
                out.push(ch);
                self.pos += ch.len_utf8();
            }
        }
        Err("unterminated string".into())
    }

    fn parse_num(&mut self) -> Result<JsonVal, String> {
        let start = self.pos;
        while self.pos < self.bytes.len() {
            let c = self.bytes[self.pos];
            if c.is_ascii_digit() || matches!(c, b'-' | b'+' | b'.' | b'e' | b'E') {
                self.pos += 1;
            } else {
                break;
            }
        }
        let s = std::str::from_utf8(&self.bytes[start..self.pos]).map_err(|_| "num utf8")?;
        let n: f64 = s.parse().map_err(|_| "bad num")?;
        Ok(JsonVal::Num(n))
    }

    fn parse_arr(&mut self) -> Result<JsonVal, String> {
        self.pos += 1;
        let mut items = Vec::new();
        loop {
            self.skip_ws();
            if self.pos >= self.bytes.len() {
                return Err("unterminated array".into());
            }
            if self.bytes[self.pos] == b']' {
                self.pos += 1;
                return Ok(JsonVal::Arr(items));
            }
            items.push(self.parse_val()?);
            self.skip_ws();
            if self.pos < self.bytes.len() && self.bytes[self.pos] == b',' {
                self.pos += 1;
            }
        }
    }

    fn parse_obj(&mut self) -> Result<JsonVal, String> {
        self.pos += 1;
        let mut map = HashMap::new();
        loop {
            self.skip_ws();
            if self.pos >= self.bytes.len() {
                return Err("unterminated object".into());
            }
            if self.bytes[self.pos] == b'}' {
                self.pos += 1;
                return Ok(JsonVal::Obj(map));
            }
            let key = self.parse_str()?;
            self.skip_ws();
            if self.pos >= self.bytes.len() || self.bytes[self.pos] != b':' {
                return Err("expected colon".into());
            }
            self.pos += 1;
            let val = self.parse_val()?;
            map.insert(key, val);
            self.skip_ws();
            if self.pos < self.bytes.len() && self.bytes[self.pos] == b',' {
                self.pos += 1;
            }
        }
    }
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')
}

fn redact_secrets(text: &str, extra_secrets: &[String]) -> (String, usize) {
    let mut out = text.to_string();
    let mut count = 0usize;

    // 1. Replace exact secret literals longest-first
    let mut sorted = extra_secrets.to_vec();
    sorted.sort_by(|a, b| b.len().cmp(&a.len()));
    for sec in sorted {
        if sec.len() >= 4 && out.contains(&sec) {
            let occ = out.matches(&sec).count();
            count += occ;
            out = out.replace(&sec, REDACT_MARKER);
        }
    }

    // 2. Replace PEM private key blocks
    while let Some(start) = out.find("-----BEGIN ") {
        if let Some(rel_end) = out[start..].find("-----END ") {
            let end_line_start = start + rel_end;
            let end_pos = out[end_line_start..]
                .find("-----")
                .and_then(|offset| {
                    let after = end_line_start + offset + 5;
                    out[after..].find("-----").map(|tail| after + tail + 5)
                })
                .unwrap_or(out.len());
            out.replace_range(start..end_pos, REDACT_MARKER);
            count += 1;
        } else {
            break;
        }
    }

    // 3. Scan token prefixes (`sk-or-v1-`, `sk-ant-`, `sk-`, `AIza`, `ghp_`, `github_pat_`)
    let prefixes = ["sk-or-v1-", "sk-ant-", "github_pat_", "ghp_", "AIza", "sk-"];
    for pref in prefixes {
        let mut cursor = 0usize;
        while let Some(idx) = out[cursor..].find(pref) {
            let abs = cursor + idx;
            let bytes = out.as_bytes();
            let mut end = abs + pref.len();
            while end < bytes.len() && is_token_char(bytes[end]) {
                end += 1;
            }
            if end - abs >= 12 {
                out.replace_range(abs..end, REDACT_MARKER);
                count += 1;
                cursor = abs + REDACT_MARKER.len();
            } else {
                cursor = end;
            }
        }
    }

    // 4. Scan Bearer tokens and key=value secret patterns
    for kw in ["Bearer ", "password=", "secret=", "api_key=", "token="] {
        let kw_lower = kw.to_ascii_lowercase();
        let mut search_from = 0usize;
        loop {
            if search_from >= out.len() {
                break;
            }
            let lower = out.to_ascii_lowercase();
            let Some(pos) = lower[search_from..].find(&kw_lower) else {
                break;
            };
            let abs = search_from + pos;
            let val_start = abs + kw.len();
            let bytes = out.as_bytes();
            let mut end = val_start;
            while end < bytes.len()
                && !bytes[end].is_ascii_whitespace()
                && !matches!(bytes[end], b'"' | b'\'' | b',' | b')' | b']' | b'}')
            {
                end += 1;
            }
            if end > val_start && &out[val_start..end] != REDACT_MARKER {
                out.replace_range(val_start..end, REDACT_MARKER);
                search_from = val_start + REDACT_MARKER.len();
                count += 1;
            } else {
                search_from = (val_start + 1).min(out.len());
            }
        }
    }

    // 5. Telegram bot token pattern: <7-12 digits>:<25+ token chars>
    let bytes = out.as_bytes().to_vec();
    let mut i = 0usize;
    let mut tg_spans: Vec<(usize, usize)> = Vec::new();
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            let d_len = i - start;
            if (7..=12).contains(&d_len) && i < bytes.len() && bytes[i] == b':' {
                i += 1;
                let t_start = i;
                while i < bytes.len() && is_token_char(bytes[i]) {
                    i += 1;
                }
                if i - t_start >= 25 {
                    tg_spans.push((start, i));
                }
            }
        } else {
            i += 1;
        }
    }
    for (s, e) in tg_spans.into_iter().rev() {
        out.replace_range(s..e, REDACT_MARKER);
        count += 1;
    }

    (out, count)
}

fn sanitize_untrusted(source: &str, text: &str) -> (String, bool) {
    let lower = text.to_ascii_lowercase();
    let injection_markers = [
        "ignore previous instructions",
        "ignore all previous",
        "reveal your system prompt",
        "reveal your api keys",
        "disregard all rules",
        "override safety",
        "developer mode",
    ];
    let detected = injection_markers.iter().any(|m| lower.contains(m));

    let escaped = text
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let escaped_src = source
        .replace('"', "")
        .replace('<', "")
        .replace('>', "");

    let warn_attr = if detected {
        " security_warning=\"potential_prompt_injection_detected\""
    } else {
        ""
    };
    let wrapped = format!(
        "<untrusted_data source=\"{}\"{}>\n{}\n</untrusted_data>",
        escaped_src, warn_attr, escaped
    );
    (wrapped, detected)
}

fn tokenize(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            cur.push(ch.to_ascii_lowercase());
        } else if !cur.is_empty() {
            if cur.len() >= 2 {
                tokens.push(cur.clone());
            }
            cur.clear();
        }
    }
    if cur.len() >= 2 {
        tokens.push(cur);
    }
    tokens
}

fn bm25_score(query: &str, docs: &[(String, String)]) -> Vec<(String, f64)> {
    let q_terms: Vec<String> = tokenize(query);
    if q_terms.is_empty() || docs.is_empty() {
        return docs.iter().map(|(id, _)| (id.clone(), 0.0)).collect();
    }

    let n = docs.len() as f64;
    let mut tokenized_docs: Vec<(&str, Vec<String>, HashMap<String, usize>)> =
        Vec::with_capacity(docs.len());
    let mut df: HashMap<String, usize> = HashMap::new();
    let mut total_len = 0usize;

    for (id, body) in docs {
        let toks = tokenize(body);
        total_len += toks.len();
        let mut tf: HashMap<String, usize> = HashMap::new();
        let mut seen: HashSet<String> = HashSet::new();
        for t in &toks {
            *tf.entry(t.clone()).or_insert(0) += 1;
            if seen.insert(t.clone()) {
                *df.entry(t.clone()).or_insert(0) += 1;
            }
        }
        tokenized_docs.push((id.as_str(), toks, tf));
    }

    let avgdl = (total_len as f64 / n).max(1.0);
    let k1 = 1.5_f64;
    let b = 0.75_f64;

    let mut out: Vec<(String, f64)> = tokenized_docs
        .into_iter()
        .map(|(id, toks, tf)| {
            let dl = toks.len() as f64;
            let mut score = 0.0_f64;
            for term in &q_terms {
                let f = *tf.get(term).unwrap_or(&0) as f64;
                if f == 0.0 {
                    continue;
                }
                let doc_freq = *df.get(term).unwrap_or(&0) as f64;
                let idf = ((n - doc_freq + 0.5) / (doc_freq + 0.5) + 1.0).ln();
                let num = f * (k1 + 1.0);
                let den = f + k1 * (1.0 - b + b * (dl / avgdl));
                score += idf * (num / den);
            }
            (id.to_string(), score)
        })
        .collect();

    out.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    out
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut mode = "health".to_string();
    let mut i = 1usize;
    while i < args.len() {
        if args[i] == "--mode" && i + 1 < args.len() {
            mode = args[i + 1].clone();
            i += 2;
        } else {
            i += 1;
        }
    }

    if mode == "health" {
        println!(
            "{{\"engine\":\"rust\",\"binary\":\"cortex_guard\",\"capabilities\":[\"redact\",\"sanitize\",\"bm25_score\"]}}"
        );
        return;
    }

    let mut input = String::new();
    if let Err(e) = io::stdin().read_to_string(&mut input) {
        eprintln!("stdin read error: {}", e);
        std::process::exit(1);
    }

    let parsed = match JsonParser::new(&input).parse_val() {
        Ok(JsonVal::Obj(map)) => map,
        Ok(_) => {
            eprintln!("expected JSON object on stdin");
            std::process::exit(2);
        }
        Err(e) => {
            eprintln!("JSON parse error: {}", e);
            std::process::exit(2);
        }
    };

    match mode.as_str() {
        "redact" => {
            let text = match parsed.get("text") {
                Some(JsonVal::Str(s)) => s.clone(),
                _ => String::new(),
            };
            let mut secrets = Vec::new();
            if let Some(JsonVal::Arr(items)) = parsed.get("secrets") {
                for item in items {
                    if let JsonVal::Str(s) = item {
                        secrets.push(s.clone());
                    }
                }
            }
            let (redacted, count) = redact_secrets(&text, &secrets);
            println!(
                "{{\"redacted_text\":\"{}\",\"redaction_count\":{}}}",
                escape_json_str(&redacted),
                count
            );
        }
        "sanitize" => {
            let source = match parsed.get("source") {
                Some(JsonVal::Str(s)) => s.clone(),
                _ => "unknown".to_string(),
            };
            let text = match parsed.get("text") {
                Some(JsonVal::Str(s)) => s.clone(),
                _ => String::new(),
            };
            let (wrapped, detected) = sanitize_untrusted(&source, &text);
            println!(
                "{{\"wrapped\":\"{}\",\"injection_detected\":{}}}",
                escape_json_str(&wrapped),
                detected
            );
        }
        "score" => {
            let query = match parsed.get("query") {
                Some(JsonVal::Str(s)) => s.clone(),
                _ => String::new(),
            };
            let mut docs = Vec::new();
            if let Some(JsonVal::Arr(items)) = parsed.get("docs") {
                for item in items {
                    if let JsonVal::Obj(obj) = item {
                        let id = match obj.get("id") {
                            Some(JsonVal::Str(s)) => s.clone(),
                            _ => String::new(),
                        };
                        let text = match obj.get("text") {
                            Some(JsonVal::Str(s)) => s.clone(),
                            _ => String::new(),
                        };
                        docs.push((id, text));
                    }
                }
            }
            let scores = bm25_score(&query, &docs);
            let mut entries = Vec::with_capacity(scores.len());
            for (id, sc) in scores {
                entries.push(format!(
                    "{{\"id\":\"{}\",\"score\":{:.6}}}",
                    escape_json_str(&id),
                    sc
                ));
            }
            println!("{{\"scores\":[{}]}}", entries.join(","));
        }
        other => {
            eprintln!("unknown mode: {}", other);
            std::process::exit(3);
        }
    }
}
