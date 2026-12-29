import asyncio
import pygame

pygame.init()
screen = pygame.display.set_mode((480, 640))
pygame.display.set_caption("Sticker catcher")
clock = pygame.time.Clock()


async def main():
    basket = pygame.Rect(190, 580, 100, 24)

    running = True
    while running:
        for event in pygame.event.get():
            if event.type == pygame.QUIT:
                running = False

        # move the basket with the arrow keys
        keys = pygame.key.get_pressed()
        if keys[pygame.K_LEFT]:
            basket.x -= 7
        if keys[pygame.K_RIGHT]:
            basket.x += 7
        basket.clamp_ip(screen.get_rect())

        screen.fill((223, 227, 232))
        pygame.draw.rect(screen, (22, 24, 29), basket, border_radius=8)
        pygame.display.flip()

        clock.tick(60)
        await asyncio.sleep(0)


asyncio.run(main())
