#pragma once
// Camera pin map. Default = the common "ESP32-S3-CAM" boards with a 24-pin FPC socket
// (Freenove ESP32-S3-WROOM CAM and the many look-alikes with two USB-C ports).
// A different board? Override any of these with -D flags in platformio.ini, e.g. -DCAM_PIN_XCLK=10.
#ifndef CAM_PIN_PWDN
#define CAM_PIN_PWDN -1
#endif
#ifndef CAM_PIN_RESET
#define CAM_PIN_RESET -1
#endif
#ifndef CAM_PIN_XCLK
#define CAM_PIN_XCLK 15
#endif
#ifndef CAM_PIN_SIOD
#define CAM_PIN_SIOD 4
#endif
#ifndef CAM_PIN_SIOC
#define CAM_PIN_SIOC 5
#endif
#ifndef CAM_PIN_D0
#define CAM_PIN_D0 11   // Y2
#endif
#ifndef CAM_PIN_D1
#define CAM_PIN_D1 9    // Y3
#endif
#ifndef CAM_PIN_D2
#define CAM_PIN_D2 8    // Y4
#endif
#ifndef CAM_PIN_D3
#define CAM_PIN_D3 10   // Y5
#endif
#ifndef CAM_PIN_D4
#define CAM_PIN_D4 12   // Y6
#endif
#ifndef CAM_PIN_D5
#define CAM_PIN_D5 18   // Y7
#endif
#ifndef CAM_PIN_D6
#define CAM_PIN_D6 17   // Y8
#endif
#ifndef CAM_PIN_D7
#define CAM_PIN_D7 16   // Y9
#endif
#ifndef CAM_PIN_VSYNC
#define CAM_PIN_VSYNC 6
#endif
#ifndef CAM_PIN_HREF
#define CAM_PIN_HREF 7
#endif
#ifndef CAM_PIN_PCLK
#define CAM_PIN_PCLK 13
#endif
