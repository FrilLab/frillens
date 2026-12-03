#![forbid(unsafe_code)]

use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn abi_version() -> u32 {
    1
}

use frillens_binary::IsoValidator;

#[wasm_bindgen]
pub struct IsoValidation(Option<IsoValidator>);

#[wasm_bindgen]
impl IsoValidation {
    #[wasm_bindgen(constructor)]
    pub fn new(quicktime: bool) -> Self {
        Self(Some(IsoValidator::new(quicktime)))
    }

    pub fn push(&mut self, chunk: &[u8]) -> u8 {
        match self.0.as_mut() {
            Some(validator) => validator
                .push(chunk)
                .map_or_else(|status| status as u8, |()| 0),
            None => 1,
        }
    }

    pub fn finish(&mut self) -> u8 {
        self.0
            .take()
            .map_or(1, |validator| validator.finish() as u8)
    }
}
