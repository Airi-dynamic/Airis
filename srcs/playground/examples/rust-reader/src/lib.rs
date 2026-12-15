pub trait Reader {
    fn read(&self) -> &str;
}

pub struct StaticReader(pub String);

impl Reader for StaticReader {
    fn read(&self) -> &str {
        &self.0
    }
}
