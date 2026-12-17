idf_component_register(
    SRCS "node.c"
    INCLUDE_DIRS "." "../../firmware/common"
    REQUIRES esp_wifi esp_netif esp_event esp_timer nvs_flash json esp_driver_gpio
)
