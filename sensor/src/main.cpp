#include <Arduino.h>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include "../../firmware/include/secrets.h"
#include "../../firmware/src/probe.h"

OneWire wire(9);  // XIAO ESP32-S3 D10
DallasTemperature sensors(&wire);
WiFiUDP udp;

void setup() {
  Serial.begin(115200);
  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(AP_SSID, AP_PASS);
}

void loop() {
  uint32_t start = millis();
  static unsigned attempts = 0;
  bool online = WiFi.status() == WL_CONNECTED;
  if (!online && ++attempts % 30 == 0) WiFi.reconnect();
  sensors.begin();
  DeviceAddress addr;
  if (sensors.getAddress(addr, 0) && sensors.requestTemperaturesByAddress(addr)) {
    float c = sensors.getTempC(addr);
    if (c >= -55 && c <= 125) {
      ProbeReading r = {ESP.getEfuseMac(), (int16_t)lroundf(c * 10)};
      bool sent = false;
      if (online && udp.beginPacket(WiFi.gatewayIP(), PROBE_PORT)) {
        udp.write((const uint8_t *)&r, sizeof(r));
        sent = udp.endPacket();
      }
      Serial.printf("GPIO9 %.2f C, Wi-Fi %s, UDP %s\n", c, online ? "connected" : "offline", sent ? "sent" : "idle");
      uint32_t elapsed = millis() - start;
      if (elapsed < 2000) delay(2000 - elapsed);
      return;
    }
  }
  Serial.println("GPIO9 no valid temperature");
  delay(3000);
}
