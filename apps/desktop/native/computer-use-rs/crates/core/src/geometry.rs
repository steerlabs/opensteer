use crate::*;
impl Geometry {
    pub fn desktop(&self, p: Point) -> Point {
        Point {
            x: self.origin.x + p.x * self.scale,
            y: self.origin.y + p.y * self.scale,
        }
    }
    pub fn pixel(&self, p: Point) -> Point {
        Point {
            x: (p.x - self.origin.x) / self.scale,
            y: (p.y - self.origin.y) / self.scale,
        }
    }
    pub fn validate(&self) -> bool {
        self.origin.x.abs() <= 1e6
            && self.origin.y.abs() <= 1e6
            && (0.05..=16.0).contains(&self.scale)
            && (1..=16384).contains(&self.screenshot.width)
            && (1..=16384).contains(&self.screenshot.height)
            && self.os_scale.is_none_or(|s| (0.5..=8.0).contains(&s))
            && self
                .display_id
                .as_ref()
                .is_none_or(|s| !s.is_empty() && s.encode_utf16().count() <= 128)
    }
}
impl Size {
    pub fn fit(self, side: u32, pixels: u32) -> Self {
        let ratio = (side as f64 / self.width.max(self.height) as f64)
            .min((pixels as f64 / (self.width as f64 * self.height as f64)).sqrt())
            .min(1.);
        Self {
            width: ((self.width as f64 * ratio) as u32).max(1),
            height: ((self.height as f64 * ratio) as u32).max(1),
        }
    }
}
impl Rect {
    pub fn contains(&self, p: Point) -> bool {
        p.x >= self.x && p.x < self.x + self.width && p.y >= self.y && p.y < self.y + self.height
    }
    /// Absolute SendInput uses the entire virtual desktop, including negative origins.
    pub fn absolute(&self, p: Point) -> DriverResult<(i32, i32)> {
        if !self.contains(p) || self.width < 2. || self.height < 2. {
            return Err(DriverError::stale());
        }
        let axis = |pos: f64, min: f64, span: f64| {
            ((pos.floor() - min) * 65535. / (span - 1.)).round() as i32
        };
        Ok((
            axis(p.x, self.x, self.width),
            axis(p.y, self.y, self.height),
        ))
    }
}
impl Observation {
    pub fn validate(&self) -> DriverResult<()> {
        if !self.transform.validate()
            || self.tree.len() > MAX_TREE_BYTES
            || self.element_count > MAX_ELEMENTS
            || self.windows.len() > 64
            || self.blocked_by.len() > 8
            || !(1..=10000).contains(&self.geometry.width)
            || !(1..=10000).contains(&self.geometry.height)
            || !(0.1..=8.).contains(&self.window.scale)
            || self.screenshot.as_ref().is_some_and(|s| {
                s.base64.len() > 600000
                    || s.width.max(s.height) > 1440
                    || s.width * s.height > 1150000
                    || s.width != self.transform.screenshot.width
                    || s.height != self.transform.screenshot.height
            })
        {
            Err(DriverError::failed("Invalid window observation."))
        } else {
            Ok(())
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn virtual_desktop() {
        let r = Rect {
            x: -1920.,
            y: -200.,
            width: 3840.,
            height: 1280.,
        };
        assert_eq!(
            r.absolute(Point {
                x: -1920.,
                y: -200.
            })
            .unwrap(),
            (0, 0)
        );
        assert_eq!(
            r.absolute(Point { x: 1919., y: 1079. }).unwrap(),
            (65535, 65535)
        );
        assert!(r.absolute(Point { x: 1920., y: 0. }).is_err());
        let g = Geometry {
            coordinate_space: CoordinateSpace::Pixels,
            origin: Point { x: -200., y: 10. },
            scale: 1.25,
            screenshot: Size {
                width: 500,
                height: 200,
            },
            os_scale: Some(2.),
            display_id: None,
        };
        let p = Point { x: 80., y: 16. };
        assert_eq!(g.desktop(p), Point { x: -100., y: 30. });
        assert_eq!(g.pixel(g.desktop(p)), p);
    }
    #[test]
    fn fit_caps() {
        for size in [
            Size {
                width: 1080,
                height: 1920,
            },
            Size {
                width: 8192,
                height: 8192,
            },
            Size {
                width: 320,
                height: 100,
            },
        ] {
            let s = size.fit(1440, 1150000);
            assert!(s.width.max(s.height) <= 1440 && s.width * s.height <= 1150000);
        }
    }
}
