Pod::Spec.new do |s|
  s.name = 'OpensteerNativeLayout'
  s.version = '1.0.0'
  s.summary = 'Native UIKit layout metrics and scroll-edge effect binding for Opensteer Mobile'
  s.description = 'Reports UIKit geometry (verticalBarEdge, bottomBarInset, hinge, reserved regions), binds UIScrollView scroll-edge effects + vertical-bar bleed, and shows a view in a window of its own.'
  s.license = { :type => 'MIT' }
  s.author = 'Opensteer'
  s.homepage = 'https://opensteer.com'
  s.platforms = { :ios => '16.0' }
  s.swift_version = '5.9'
  s.source = { :git => '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.dependency 'React-RCTFabric'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.frameworks = 'UIKit'
  s.source_files = '*.{swift,h,mm}'
end
