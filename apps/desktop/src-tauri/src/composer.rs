// macOS 27 presents Write with Siri independently of WKWebView's Writing
// Tools preference. Suppress the lightweight controller's mouse entry and
// presentation in this process only. Leave text input and selection alone.
use objc2::{
  ffi,
  runtime::{AnyClass, AnyObject, MethodImplementation, Sel},
  sel,
};

extern "C-unwind" fn skip_hover(_: *mut AnyObject, _: Sel, _: *mut AnyObject) {
  static FIRST: std::sync::Once = std::sync::Once::new();
  FIRST.call_once(|| log::info!("Ignored Siri hover event"));
}

extern "C-unwind" fn skip_show(_: *mut AnyObject, _: Sel, _: isize, _: *mut AnyObject) {
  static FIRST: std::sync::Once = std::sync::Once::new();
  FIRST.call_once(|| log::info!("Skipped Siri lightweight presentation"));
}

pub fn install() {
  // Private AppKit implementation detail. Skip absent or changed methods.
  let Some(cls) = AnyClass::get(c"NSCampoLightweightUIController") else { return };
  let hover: extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) = skip_hover;
  let show: extern "C-unwind" fn(*mut AnyObject, Sel, isize, *mut AnyObject) = skip_show;
  for (selector, callback, encoding) in [
    (sel!(mouseEnteredTrackingArea:), hover.__imp(), c"v24@0:8@16"),
    (sel!(showWithMode:forView:), show.__imp(), c"v32@0:8q16@24"),
    (sel!(showExpandedForView:), hover.__imp(), c"v24@0:8@16"),
  ] {
    let Some(method) = cls.instance_method(selector) else { continue };
    if cls.superclass().and_then(|base| base.instance_method(selector)).is_some() {
      continue;
    }
    // SAFETY: check the complete Objective-C ABI against the corresponding
    // callback before replacing this controller's own method at startup.
    unsafe {
      if std::ffi::CStr::from_ptr(ffi::method_getTypeEncoding(method)) == encoding {
        ffi::method_setImplementation(method, callback);
      }
    }
  }
}
