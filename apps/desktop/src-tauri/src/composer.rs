// macOS 27 can attach a Write with Siri child window even when WebKit's
// writingToolsBehavior is none. Filter only that overlay on our own window.
// Unknown AppKit implementations fall back to the normal window behavior.
use objc2::{
  class, ffi, msg_send,
  runtime::{AnyObject, MethodImplementation, Sel},
  sel,
};
use std::cell::Cell;

thread_local! {
  static ACTIVE: Cell<*const AnyObject> = const { Cell::new(std::ptr::null()) };
}

type AddChild = extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject, isize);

extern "C-unwind" fn add_child(window: *mut AnyObject, _: Sel, child: *mut AnyObject, order: isize) {
  // SAFETY: AppKit supplies live NSWindows on the main thread. Only TaoWindow
  // receives this override. Forward all other child windows to NSWindow.
  unsafe {
    if ACTIVE.get() == window
      && !child.is_null()
      && (*child).class().name().to_bytes() == b"NSCampoLightweightUIHostWindow"
    {
      let _: () = msg_send![child, orderOut: std::ptr::null::<AnyObject>()];
      static FIRST: std::sync::Once = std::sync::Once::new();
      FIRST.call_once(|| log::info!("Blocked Write with Siri child window"));
      return;
    }
    let _: () = msg_send![super(window, class!(NSWindow)), addChildWindow: child, ordered: order];
  }
}

fn install(window: &AnyObject) -> bool {
  let mut cls = window.class();
  while cls.superclass() != Some(class!(NSWindow)) {
    let Some(parent) = cls.superclass() else { return false };
    cls = parent;
  }
  let selector = sel!(addChildWindow:ordered:);
  if cls.name().to_bytes() != b"TaoWindow" || cls.verify_sel::<(*mut AnyObject, isize), ()>(selector).is_err() {
    return false;
  }
  let Some(method) = cls.instance_method(selector) else { return false };
  let implementation = (add_child as AddChild).__imp();
  if std::ptr::fn_addr_eq(method.implementation(), implementation) {
    return true;
  }
  // SAFETY: ABI verified above. Never replace an existing implementation.
  unsafe {
    ffi::class_addMethod(
      std::ptr::from_ref(cls).cast_mut(),
      selector,
      implementation,
      ffi::method_getTypeEncoding(method),
    )
    .as_bool()
  }
}

pub fn focus(webview: tauri::webview::PlatformWebview, active: bool) {
  // SAFETY: Tauri runs with_webview on the main thread with a live WKWebView.
  let window: *mut AnyObject = unsafe { msg_send![webview.inner().cast::<AnyObject>(), window] };
  if window.is_null() {
    return;
  }
  if active {
    // SAFETY: The view's window is live for the duration of this callback.
    if unsafe { install(&*window) } {
      ACTIVE.set(window);
    } else {
      log::warn!("Composer window filter unavailable");
    }
  } else if ACTIVE.get() == window {
    ACTIVE.set(std::ptr::null());
  }
}
