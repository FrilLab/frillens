#![forbid(unsafe_code)]

mod iso;
pub use iso::{IsoValidator, Status};

mod model;
pub use model::{GlbLayout, InvalidGlb};

mod image;
pub use image::{RasterHeader, raster_header};

mod font;
pub use font::{FontDetails, FontError, inspect_font};

mod wave;
pub use wave::WaveValidator;

mod mp3;
pub use mp3::Mp3Validator;

mod raster_stream;
pub use raster_stream::{RasterFormat, RasterStreamMeta, RasterStreamValidator};

mod hdr;
pub use hdr::{HdrHeader, HdrOrientation, HdrPreviewDecoder, parse_hdr_header};

mod ktx2;
pub use ktx2::{Ktx2HeaderInfo, inspect_ktx2_header};
