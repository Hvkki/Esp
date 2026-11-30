// esp-pusher end-to-end test: blinks the on-board LED and prints to the
// native USB serial port so you can read it back with get_serial_log.
#include <Arduino.h>

#ifndef LED_PIN
  #ifdef RGB_BUILTIN
    #define LED_PIN RGB_BUILTIN   // DevKitC-1 addressable RGB LED (GPIO48 or GPIO38)
  #elif defined(LED_BUILTIN)
    #define LED_PIN LED_BUILTIN
  #else
    #define LED_PIN 2             // plain LED + resistor on GPIO2
  #endif
#endif

#ifndef BLINK_MS
  #define BLINK_MS 500
#endif

static uint32_t counter = 0;

void setup() {
  Serial.begin(115200);
  pinMode(LED_PIN, OUTPUT);
  delay(1500);  // give the phone time to reopen the USB port after reset
  Serial.printf("esp-pusher blink: built %s %s, LED pin %d, period %d ms\n",
                __DATE__, __TIME__, LED_PIN, BLINK_MS);
}

void loop() {
  digitalWrite(LED_PIN, HIGH);  // on RGB_BUILTIN this lights the RGB LED white
  delay(BLINK_MS);
  digitalWrite(LED_PIN, LOW);
  delay(BLINK_MS);
  Serial.printf("blink %lu\n", (unsigned long)++counter);
}
