//! Local embedding server adapter (OpenAI-compatible `POST /embeddings`), e.g.
//! an ONNX or TEI process serving `voyage-4-nano` on localhost.

use kb_core::embed::Embedder;
use serde_json::{Value, json};

pub struct HttpEmbedder {
    pub url: String,
    pub model: String,
    pub dim: usize,
}

impl Embedder for HttpEmbedder {
    fn model(&self) -> &str {
        &self.model
    }
    fn dim(&self) -> usize {
        self.dim
    }
    fn embed(&self, texts: &[String]) -> Result<Vec<Vec<f32>>, String> {
        let body = json!({ "model": self.model, "input": texts, "dimensions": self.dim });
        let mut resp = ureq::post(&self.url)
            .send_json(&body)
            .map_err(|e| format!("embedder: {e}"))?;
        let v: Value = resp
            .body_mut()
            .read_json()
            .map_err(|e| format!("embedder: {e}"))?;
        let data = v["data"]
            .as_array()
            .ok_or("embedder: response has no data array")?;
        let out: Vec<Vec<f32>> = data
            .iter()
            .map(|d| {
                d["embedding"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_f64)
                            .map(|x| x as f32)
                            .collect()
                    })
                    .unwrap_or_default()
            })
            .collect();
        if out.len() != texts.len() || out.iter().any(|v: &Vec<f32>| v.len() != self.dim) {
            return Err(format!(
                "embedder: expected {} vectors of {} floats",
                texts.len(),
                self.dim
            ));
        }
        Ok(out)
    }
}
