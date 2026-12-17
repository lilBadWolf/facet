# Facet body node template for the ESP32-C3 Super Mini (wheels, head, lights, senses).
# Talks to the face over ESP-NOW; protocol in ../firmware/common/facet_link.h.
# Build: idf.py set-target esp32c3 && idf.py menuconfig (Facet node) && idf.py flash monitor
cmake_minimum_required(VERSION 3.16)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(facet-node)
