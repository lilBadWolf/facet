# SenseBot: firmware for an ESP32-C3 Super Mini sensor station. It joins Wi-Fi, announces
# itself as _facet._tcp kind=sensor with what it can sense (caps), and serves readings:
#   climate   DHT22 / AM2302            GET /api/climate  (the tool server's room_climate)
#   presence  LD2410C mmWave radar      reported to the tool server's POST /presence
#   distance  VL53L1X (TOF400C)         GET /api/distance
#   location  ATGM336H GPS + PPS        GET /api/location
# and a dashboard at /.
# Build: idf.py set-target esp32c3 && idf.py build   (ESP-IDF 5.5)
cmake_minimum_required(VERSION 3.16)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
set(PROJECT_VER "0.1.0")
project(sensebot)
