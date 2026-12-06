//! MemoryBackend trait for all storage backends.

use myjarvis_core::{MyJarvisError, RetrievalResult};
use serde_json::Value;

pub trait MemoryBackend: Send + Sync {
    fn backend_id(&self) -> &str;
    fn store(
        &self,
        content: &str,
        source: &str,
        metadata: Option<&Value>,
    ) -> Result<String, MyJarvisError>;
    fn retrieve(
        &self,
        query: &str,
        top_k: usize,
    ) -> Result<Vec<RetrievalResult>, MyJarvisError>;
    fn delete(&self, doc_id: &str) -> Result<bool, MyJarvisError>;
    fn clear(&self) -> Result<(), MyJarvisError>;
    fn count(&self) -> Result<usize, MyJarvisError>;
}
