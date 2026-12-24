/// Dense embedding backend. `None` is the lexical floor: BM25 alone, no model weights.
pub trait Embedder: Send + Sync {
    /// Model id recorded alongside vectors, e.g. `voyage-4-nano`.
    fn model(&self) -> &str;
    fn dim(&self) -> usize;
    /// One vector per input, each `dim()` long.
    fn embed(&self, texts: &[String]) -> Result<Vec<Vec<f32>>, String>;
}

pub const DENSE_DIM: usize = 1024;
